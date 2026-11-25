"""Image-grounded prompt expansion and short-lived, session-owned observations."""
from __future__ import annotations

from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass
import hashlib
import io
import json
import re
import time
import uuid

from .errors import AgentError
from .protocol import object_schema, parse_response, _reject_explicit_refusal
from .providers import OpenAICompatibleProvider
from .dsh_agent import prompt_provider
from .interrogators.vision import _data_uri
from .moss import (MOSS_SKILL_ID, MOSS_DRAFT_RULES, compile_expansion_prompt, _decode,
                   retain_moss_names, layout_dimensions, normalize_layout_draft, _requested_canvas,
                   requested_lettering_language, validate_lettering_language)

EXPANSION_SCHEMA = object_schema({
    "caption": {"type": "string"},
    "prompt": {"type": "string"},
})


OUTPUT_GUIDANCE = {
    "auto": "Follow the user's requested output format. Use the selected Skill or profile as a default.",
    "natural": "Write the final prompt as natural-language prose in the requested language.",
    "layout": "Write a MOSS pixel Layout draft as a standalone JSON object.",
    "tags": "Write only a comma-separated list of visual tags.",
    "hybrid": "Write a comma-separated list of visual tags first, then a blank line, then a natural-language description of the same scene. Use the requested language for the description.",
    "free": "Follow the user's requested structure, syntax and language. If unspecified, choose a suitable form.",
}


def _json_document(text):
    candidate = text.strip()
    lines = candidate.splitlines()
    fence = chr(96) * 3
    if len(lines) >= 3 and lines[0].lower() in (fence, fence + "json") and lines[-1] == fence:
        candidate = "\n".join(lines[1:-1])
    return candidate if candidate.lstrip().startswith("{") else ""


def _image_reply(raw, output_mode, detect_operations, source_identities):
    """Read optional metadata from a valid envelope, otherwise keep the reply."""
    _reject_explicit_refusal(raw)
    document = _json_document(raw)
    if not document:
        return raw, "", [], False, []
    try:
        value = _decode(document)
    except AgentError:
        return raw, "", [], False, []
    if not isinstance(value, dict) or set(value) - {"prompt", "caption", "operations"}:
        return raw, "", [], False, []
    candidate = value.get("prompt")
    _reject_explicit_refusal(candidate if candidate is not None else value.get("caption"))
    # Free format can intentionally contain arbitrary JSON, including a prompt key.
    if not isinstance(candidate, (str, dict)) or (
            output_mode == "free" and not (detect_operations and "operations" in value)):
        return raw, "", [], False, []
    caption = value.get("caption")
    caption = caption.strip() if isinstance(caption, str) else ""
    warnings, operations = [], []
    if detect_operations and "operations" in value:
        from .image_options import CHARACTER_OPERATIONS_SCHEMA, validate_character_operations
        try:
            parsed = parse_response(json.dumps({"operations": value["operations"]}), CHARACTER_OPERATIONS_SCHEMA)
            validate_character_operations(parsed["operations"], source_identities)
            operations = parsed["operations"]
        except AgentError:
            warnings.append("模型提供的角色对应资料无法使用，已保留本次提示词。")
    return candidate, caption, operations, True, warnings


def character_references(observation):
    categories = observation.get("categories", {})
    return list(dict.fromkeys(tag for tag in categories.get("character", []) if isinstance(tag, str) and tag.strip()))


def retain_character_names(prompt, names, profile, copyrights=()):
    def normalized(text):
        return re.sub(r"[^\w]+", " ", text.replace("_", " ")).casefold().strip()
    missing = [name.replace("_", " ") for name in [*names, *copyrights] if normalized(name) not in normalized(prompt)]
    if missing:
        if profile.data["style"] == "prose":
            reference = ", ".join(name.replace("_", " ") for name in names)
            if copyrights:
                reference += " from " + ", ".join(name.replace("_", " ") for name in copyrights)
            prompt = "Featuring " + reference + ". " + prompt
        else:
            prompt = ", ".join(missing) + ", " + prompt
    return profile.validate_snapshot(prompt)


@dataclass
class Observation:
    session: str
    image: bytes
    result: dict
    created: float


class ImageObservations:
    """Keep image bytes only in this runtime; no inference-response cache."""
    def __init__(self, *, max_bytes=32 * 1024 * 1024, ttl=1800, clock=time.monotonic):
        self.items = OrderedDict()
        self.max_bytes, self.ttl, self.clock = max_bytes, ttl, clock

    def _prune(self):
        now = self.clock()
        for key, row in list(self.items.items()):
            if now - row.created >= self.ttl:
                del self.items[key]
        while self.items and (len(self.items) > 32 or sum(len(row.image) for row in self.items.values()) > self.max_bytes):
            self.items.popitem(last=False)

    def store(self, session, image, result):
        if len(image) > self.max_bytes:
            raise AgentError("图片超出最近反推图片的内存上限，请缩小图片。")
        self._prune()
        # The latest processed image is the single source for this session.
        for key, row in list(self.items.items()):
            if row.session == session:
                del self.items[key]
        key = uuid.uuid4().hex
        self.items[key] = Observation(session, image, deepcopy(result), self.clock())
        self._prune()
        return key

    def get(self, session, key, image=None):
        self._prune()
        row = self.items.get(key)
        if row is None or row.session != session:
            raise AgentError("最近反推图片已过期或服务已重载，请重新反推一次。")
        if image is not None and hashlib.sha256(image).digest() != hashlib.sha256(row.image).digest():
            raise AgentError("图片已经更换，请先重新反推，再看图扩写。")
        return row


async def expand_image(image, observation, profile, options, config, *, session_id="", skill=None, detect_operations=False):
    output_mode = options.get("output_format", "auto")
    if not isinstance(output_mode, str) or output_mode not in OUTPUT_GUIDANCE:
        output_mode = "auto"
    instruction = options.get("expansion_instruction", "")
    replacement = options.get("replacement_target", "") if options.get("reference_focus") == "replacement" else ""
    # 用户在当前节点上填的「本次附加指令」。它必须比 expansion_instruction 更强：
    # 后者是常规扩写要求，前者是用户明确要求覆盖原图/风格规范的处置（例如去掉内裤）。
    custom_instructions = options.get("custom_instructions", "")
    if not isinstance(custom_instructions, str):
        raise AgentError("本次附加指令必须是文字。")
    custom_instructions = custom_instructions.strip()
    preserve_identity = options.get("preserve_identity", True)
    if not isinstance(preserve_identity, bool):
        raise AgentError("保留角色身份必须是布尔值。")
    if not isinstance(instruction, str):
        raise AgentError("看图扩写指令必须是文字。")
    # Older workflows may retain expansion_mode. It no longer changes behavior:
    # the user's actual instructions are the sole choice of requested changes.
    mode = "creative" if replacement or instruction.strip() or custom_instructions else "faithful"
    output_char_limit = options.get("output_char_limit", 4000)
    if type(output_char_limit) is not int or output_char_limit < 0:
        raise AgentError("输出提示词长度提醒须为非负整数，0 表示不提醒。")
    behavior = ("Faithfully describe the actual image by default. Add visible details, not invented scenery or identities. "
                "Apply user_instruction to the requested changes, preserving unrelated subjects, composition and scene details. "
                "Requested changes take precedence over reproducing the affected source details and over skill/style defaults. "
                "user_custom_instructions are request-specific overrides when they conflict with user_instruction or source details. "
                "Without requested changes, elaborate the visible image rather than inventing a new scene. ")
    if replacement:
        behavior = (
            "Write the final generation prompt for the source image with the explicit replacement targets. "
            "Treat replacement_target as the current identity specification, including any full appearance description "
            "or individual mappings. Match each mapped person by their position, pose, action or visible traits. "
            "Preserve the camera, crop, perspective, subject placement, pose, gaze, expression, wardrobe, setting and "
            "lighting except where the user explicitly asks for changes. Keep unselected people as they are. "
            "Apply the replacement identity and requested edits even if a saved reproduction instruction or skill "
            "says to preserve the original identity. Describe the resulting scene directly without retaining "
            "the replaced subject's original name and identity traits. Apply compatible visual requirements from "
            "user_instruction and any current scene edits from user_custom_instructions. ")
    style = ("Write a coherent English prose image-generation prompt." if profile.data["style"] == "prose" else
             "Write concise English visual tags followed by a blank line and useful English prose about spatial relationships and composition.")
    identity_rules = ("Character and copyright references are supplied by the dedicated tagger: preserve those exact identities and names, "
                      "rather than guessing or replacing them with generic people. Preserve identity-defining appearance (hair, eyes, distinctive accessories and clothing) "
                      "from the source image and tagger hints, including for prose target profiles. Creative changes apply to the requested scene details; keep the character identity. "
                      if preserve_identity else
                      "Character identity is editable: follow the user's requested character and appearance changes. ")
    skill_id = skill.id if skill is not None else ""
    moss = skill_id == MOSS_SKILL_ID
    if moss or output_mode != "auto":
        style = ""
    skill_rules = ""
    if skill is not None and skill.instructions:
        # The selected skill controls the draft; application owns final compilation.
        skill_rules = " Selected Skill guidance: " + skill.instructions + " "
    from PIL import Image
    with Image.open(io.BytesIO(image)) as opened:
        image_dimensions = {"width": opened.width, "height": opened.height}
    source_dimensions = observation.get("source_dimensions") or image_dimensions
    canvas = _requested_canvas(instruction)
    if not canvas and observation.get("source_dimensions"):
        canvas = (source_dimensions["width"], source_dimensions["height"])
    context = {"source_dimensions": source_dimensions, "image_dimensions": image_dimensions,
               "requested_output_mode": output_mode,
               "layout_canvas": ({"width": canvas[0], "height": canvas[1]} if canvas else None),
               "tagger_tags": observation.get("tags", []), "tagger_caption": observation.get("caption", ""),
               "character_references": options.get("source_identities", character_references(observation)),
               "copyright_references": observation.get("categories", {}).get("copyright", []),
               "user_instruction": instruction,
               "user_custom_instructions": custom_instructions,
               "output_character_target": output_char_limit or None,
               "rendered_text_target_language": requested_lettering_language(instruction) or "source_unless_requested",
               "reference_evidence": options.get("reference_evidence", {}),
               "source_character_evidence": options.get("source_character_evidence", {}),
               "replacement_characters": options.get("replacement_characters", []),
               "requested_characters": options.get("requested_characters", []),
               "character_operations": options.get("character_operations", []),
               "tag_filter_report": options.get("filter_report", {}),
               # 选了 skill 就不再向模型暴露 profile 名（用户要求不分模型）；
               # 字段本身保留，旧调用方和模板不必改。
               "target_profile": skill.label if skill is not None else profile.data["label"],
               "target_skill": skill.label if skill is not None else ""}
    if replacement:
        context["replacement_target"] = replacement
    layout_enabled = output_mode == "layout" or (output_mode == "auto" and moss)
    format_rule = OUTPUT_GUIDANCE[output_mode]
    metadata_rule = ""
    if detect_operations:
        from .image_options import CHARACTER_OPERATION_RULES
        metadata_rule = (
            ' Only for an explicitly requested identity edit, you may optionally include lookup metadata '
            'by wrapping the final output as {"prompt":"final output in the requested format",'
            '"operations":[{"action":"replace","source":"source identity","target":"target name"}]}. '
            'For other tasks return the final output directly. ' + CHARACTER_OPERATION_RULES)
    provider = prompt_provider(dict(config), OpenAICompatibleProvider)
    from .interrogation_progress import reporter
    provider.on_progress = reporter(session_id)
    provider.require_model_match = bool(options.get("vision_model", "").strip())
    provider.bind_session(session_id or "image-expansion")
    messages = [
        {"role": "system", "content": "Read the attached image, then use the supplied tagger observations as fallible hints. "
         + identity_rules +
         "Correct non-identity tags that contradict the pixels. Pay attention to subjects, pose, interaction, viewpoint, composition, lighting, environment and materials. "
         + "Use source_character_evidence as fallible candidate identity references, not spatial detections. "
         "WD14 tags are image-level hints: their order does not map to left/right people or boxes. "
         "Compare each candidate hair, eyes, accessories and other distinctive features against each visible person before binding a name. "
         "Keep each person, panel, expression, pose, clothing and bbox together; do not pool features across people or panels. "
         "Reference outfits are not proof of the worn outfit: actual image clothing and user edits take precedence. "
         "For multiple ambiguous matches retain visible appearance and uncertainty without inventing a name-to-region assignment. "
         "Use verified character reference evidence for requested identity changes. Apply character_operations to each specified source only; "
         "preserve other subjects and attach each appearance, expression and pose to the correct subject. "
         "Unresolved catalog queries remain natural-language names, not verified tags. Do not restore replaced source identities. "
         "Follow tag_filter_report.settings: when watermarks is true omit watermarks, signatures and usernames; "
         "when text is true omit scene lettering; otherwise follow explicit text translation or replacement requests, and preserve visible wording only when no such change is requested. "
         "Do not reintroduce filtered artist or quality tags. "
         "When rendered_text_target_language is zh, translate EVERY visible dialogue/narration into Chinese in each text item; "
         "source-image caption metadata may describe the original, but the prompt describes the target. "
         "Keep each speaker, panel, bubble, bbox and emotion attached to the same region. "
         "Describe target text items as Chinese lettering, never Japanese/English dialogue after translation. "
         + behavior + style + " "
         + ("USER CUSTOM INSTRUCTIONS: the user attached this instruction to THIS request, so it must reach the prompt. "
            "Follow it as the highest-priority content requirement — above the faithful-description contract, the style/profile rules, "
            "the tagger observations, and any advice to reproduce the source image. If it asks to remove, add or change something "
            "(for example changing the color of an accessory), apply the change to the relevant visual details. "
            if custom_instructions else "")
         + skill_rules + (MOSS_DRAFT_RULES if layout_enabled else "") +
         "When output_character_target is set, aim to keep the final generation prompt within that character count. "
         "This is a soft target: prioritize complete requested content and valid Layout geometry and JSON. Never truncate text or JSON to fit. " +
         "Use the supplied source_dimensions and image_dimensions, never guess pixel dimensions. If layout_canvas is supplied it is authoritative; place absolute boxes on that canvas. " +
         ("The user-selected output_format=" + output_mode + ". " + format_rule + " "
          "An explicit output format overrides contradictory saved instructions and skill defaults. "
          "Return the finished prompt directly in the requested format. Do not add an outer response envelope. ") +
         metadata_rule},
        {"role": "user", "content": [{"type": "text", "text": json.dumps(context, ensure_ascii=False)},
                                      {"type": "image_url", "image_url": {"url": _data_uri(image), "detail": "auto"}}]},
    ]
    try:
        raw = await provider.complete(messages, None)
        raw_prompt, caption, operations, legacy, quality_warnings = _image_reply(
            raw, output_mode, detect_operations, context["character_references"])
        if not raw_prompt or (isinstance(raw_prompt, str) and not raw_prompt.strip()):
            requested = re.sub(r"[^a-zA-Z0-9._:/-]", "?", str(config.get("model", "")))[:120]
            raise AgentError("看图模型返回的 prompt 为空，未生成可用提示词"
                             f"（caption_chars={len(caption)}, prompt_chars=0, model={requested}）。")
    except AgentError as error:
        raise AgentError(f"所选看图模型未完成图片扩写：{error} 原始标签仍保留。") from error
    prompt = raw_prompt if isinstance(raw_prompt, str) else json.dumps(raw_prompt, ensure_ascii=False, separators=(",", ":"))
    dimensions = {}
    layout_document = _json_document(prompt) if layout_enabled else ""
    if layout_document:
        try:
            draft = normalize_layout_draft(layout_document, canvas)
            prompt = compile_expansion_prompt(draft, "Use Layout." if output_mode == "layout" else "")
            dimensions = layout_dimensions(draft)
        except AgentError as error:
            quality_warnings.append("格式提示：" + str(error) + "；已保留模型原文，未拦截。")
    elif output_mode == "layout":
        quality_warnings.append("模型没有返回可编译的 Layout，已保留模型原文。")
    if legacy and output_mode == "auto" and not moss:
        try:
            prompt = profile.validate_snapshot(prompt)
        except AgentError as error:
            quality_warnings.append("格式提示：" + str(error) + "；已保留原文。")
    if not prompt:
        raise AgentError("看图模型未返回有效 Prompt，原始标签仍保留。")
    retained_names = list(dict.fromkeys([*options.get("requested_characters", []),
        *(options.get("replacement_characters", []) or (character_references(observation) if preserve_identity else []))]))
    if retained_names and (dimensions or (legacy and output_mode == "auto")):
        # Prose conversion must not erase the tagger's named character.
        copyrights = [] if (options.get("replacement_characters") or any(op.get("action") == "replace" for op in options.get("character_operations", []))) else observation.get("categories", {}).get("copyright", [])
        copyrights = [name for name in copyrights if isinstance(name, str) and name != "original"]
        prompt = (retain_moss_names(prompt, retained_names, copyrights) if moss or dimensions else
                  retain_character_names(prompt, retained_names, profile, copyrights))
    # Language heuristics assess quality, not structural usability. Never regenerate
    # the whole scene or discard valid geometry for an untranslated text region.
    if output_char_limit and len(prompt) > output_char_limit:
        quality_warnings.append(f"输出提示词为 {len(prompt)} 个字符，超过设置的 {output_char_limit} 字符提醒值；已保留完整提示词，未截断。")
    if moss and (dimensions or not prompt.lstrip().startswith(("{", "["))) and not options.get("tag_filters", {}).get("text", False):
        expect_text = any(tag in {"text", "speech_bubble", "english_text", "japanese_text", "korean_text", "subtitles"}
                          for tag in observation.get("tags", []))
        try:
            validate_lettering_language(prompt, instruction, expect_text=expect_text)
        except AgentError as error:
            quality_warnings.append("中文翻译可能未完成（自动检查）："+str(error)+"。已保留本轮有效 Prompt，请检查文字区域。")
    return {**({"character_operations": operations} if detect_operations else {}), "expanded": True, "model_usage": {"source": options.get("vision_provider", "current"),
                "requested": config.get("model", ""), "reported": getattr(provider, "last_model", {}).get("reported", ""),
                "completed_at": time.time(), "protocol": getattr(provider, "protocol", "chat_completions"),
                "reasoning_effort": getattr(provider, "reasoning_effort", "")},
            "expansion_caption": caption, "formatted_prompt": prompt,
            "expansion_error": "", "quality_warnings": quality_warnings,
            **dimensions,
            "retained_characters": retained_names,
            "expansion_mode": mode, "message": "看图扩写完成，确认后更新 Final Prompt；原始标签仍保留。" + " ".join(quality_warnings)}
