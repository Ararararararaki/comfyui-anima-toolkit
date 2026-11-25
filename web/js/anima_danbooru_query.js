// D search rules shared by query composition, quota preparation and preset notes.
// Filters and ratings are normalized by their owning controls before calling here.
const MAX_TAGS = 8;
const FREE_METATAGS = new Set([
  "rating", "status", "is", "age", "date", "id", "limit", "score", "downvotes", "favcount",
  "width", "height", "ratio", "mpixels", "filesize", "filetype", "duration", "md5",
  "pixiv_id", "pixiv", "parent", "child", "upvote", "embedded", "tagcount", "order",
]);
const COUNTED_METATAGS = new Set(["order", "ordfav"]);
const FILTER_OWNED_PREFIXES = new Set([
  "rating", "age", "score", "favcount", "mpixels", "ratio", "filetype", "order",
  "limit", "status", "is", "date", "id",
]);
const RATIO_TOKENS = {
  wide: "ratio:>1", tall: "ratio:<1", square: "ratio:>=0.9 ratio:<=1.1", ultrawide: "ratio:>=1.5",
};
const FILETYPE_TOKENS = {
  static: "-filetype:gif -filetype:mp4 -filetype:webm", gif: "filetype:gif", video: "filetype:mp4",
};

/** Preset notes distinguish filter metadata from content tags, separately from quota. */
export function isDanbooruMetaTag(prefix) {
  return FREE_METATAGS.has(String(prefix).toLowerCase());
}

export function normalizeTags(rawValue) {
  const seen = new Set();
  const tokens = [];
  for (const rawToken of String(rawValue ?? "").trim().split(/\s+/)) {
    const token = rawToken.trim().toLowerCase();
    // The filter owns sorting; typed order tokens must not create a second owner.
    if (!token || token.startsWith("order:") || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
    if (tokens.length >= MAX_TAGS) break;
  }
  return tokens.join(" ");
}

export function stripFilterOwnedTokens(rawValue) {
  return String(rawValue ?? "").trim().split(/\s+/).filter(Boolean).filter((token) => {
    const body = token.replace(/^[-~]+/, "").toLowerCase();
    const colon = body.indexOf(":");
    return colon < 0 || !FILTER_OWNED_PREFIXES.has(body.slice(0, colon));
  }).join(" ");
}

/**
 * 本地过滤只对「普通正向标签」成立：`tag_string` 里只有它们。
 * 元标签（parent:/md5:/o: 等）、排除词（-tag）、布尔词（or/括号）在本地永远匹配不到，
 * 必须留给服务端 —— 否则收藏模式一旦降级本地筛选就必然 0 结果（redteam G3）。
 */
function isLocalFilterableTag(token) {
  const body = String(token || '');
  if (!body || body.startsWith('-') || body.startsWith('~')) return false;
  // or / 括号分组是布尔结构（`or (a b) c`），拆开后 query 会悬空、本地也永远匹配不到（R5）。
  if (body === 'or' || body.indexOf('(') >= 0 || body.indexOf(')') >= 0) return false;
  return body.indexOf(':') < 0;
}

/**
 * 排除词（`-tag` / `~tag`）可以在本地求值：`tag_string` 里没有它就成立。
 * 留在服务端会白吃一个计数标签槽，收藏 + 两个排除词就会复现用户的配额报错（R6）。
 */
function isLocalExcludableTag(token) {
  const body = String(token || '');
  if (!/^[-~]/.test(body)) return false;
  const bare = body.replace(/^[-~]+/, '');
  if (!bare || bare === 'or' || bare.indexOf('(') >= 0 || bare.indexOf(')') >= 0) return false;
  return bare.indexOf(':') < 0;
}

export function countedSearchTerms(query) {
  return String(query || "").split(/\s+/).filter(Boolean).filter((rawToken) => {
    const token = rawToken.replace(/^[-~]+/, "").toLowerCase();
    if (token === "or" || token === "(" || token === ")") return false;
    const colon = token.indexOf(":");
    if (colon < 0) return true;
    const prefix = token.slice(0, colon);
    return COUNTED_METATAGS.has(prefix) || !FREE_METATAGS.has(prefix);
  }).length;
}

export function effectiveDanbooruTagLimit(value) {
  return typeof value === "number" && value > 0 ? value : 2;
}

export function composeDanbooruQuery({ input = "", ratings = [], filters = {} } = {}) {
  const age = filters.age || (filters.ageDays ? `${filters.ageDays}days` : "");
  const parts = [
    normalizeTags(stripFilterOwnedTokens(input)),
    ratings.length ? `rating:${ratings.join(",")}` : "",
    age ? `age:<${age}` : "",
    filters.minScore ? `score:>${filters.minScore}` : "",
    filters.minFavs ? `favcount:>${filters.minFavs}` : "",
    filters.minMpixels ? `mpixels:>=${filters.minMpixels}` : "",
    RATIO_TOKENS[filters.ratio] || "",
    FILETYPE_TOKENS[filters.filetype] || "",
    filters.order ? `order:${filters.order}` : "",
  ];
  const seen = new Set();
  return parts.filter((part) => {
    if (!part) return false;
    const key = String(part).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join(" ");
}

/**
 * Produce a request snapshot.
 *
 * 2026-11-01：收藏模式的 `ordfav:<账号>` 本身占 1 个计数标签，Member 账号上限只有 2，
 * 于是「收藏 + 2 个内容标签」= 3 > 2，旧实现只能整页报错（用户实报
 * 「搜索失败，已保留原图片和位置：D站 登录账号当前最多 2 个计数标签」）。
 * 现在新增可选 `localContent`（默认 false，旧行为逐字不变）：调用方收到配额错误后可带
 * `localContent: true` 重算一次 —— 内容标签不进 query，改由前端按 `tag_string` 本地过滤
 * （返回 localTags），标签一个都不丢；D站 配额只花在 `ordfav` 与排序上。
 */
export function prepareDanbooruSearch({
  input = "", ratings = [], filters = {}, favoritesOnly = false,
  favoriteQuery = "", registered = false, tagLimit, localContent = false,
} = {}) {
  const preparedFilters = { ...filters };
  const limit = effectiveDanbooruTagLimit(tagLimit);
  const favoriteTag = favoritesOnly ? String(favoriteQuery || "").trim() : "";
  const contentTags = normalizeTags(stripFilterOwnedTokens(input)).split(/\s+/).filter(Boolean);
  // 仅当调用方明确要求（localContent）时内容标签才不进 query；其余情况逐字保持旧行为。
  // 但元标签不能一并搬到本地：它们只存在于服务端语义，本地 tag_string 里没有（G3）。
  // 含 or / 括号分组的查询是布尔结构，不能拆到本地（拆完 query 会悬空）——整体留在服务端（R5）。
  const hasBooleanTokens = contentTags.some(token => token === 'or' || /[()]/.test(token));
  const localContentActive = Boolean(favoriteTag) && localContent === true && !hasBooleanTokens;
  const requestTags = localContentActive
    ? contentTags.filter(token => !isLocalFilterableTag(token) && !isLocalExcludableTag(token) && !/^[-~]?ordfav:/i.test(token))
    : contentTags;
  const compose = () => {
    const query = composeDanbooruQuery({ input: requestTags.join(" "), ratings, filters: preparedFilters });
    return favoriteTag ? (query ? `${favoriteTag} ${query}` : favoriteTag) : query;
  };
  let query = compose();
  let droppedOrder = false;
  let shufflePage = false;
  let counted = countedSearchTerms(query);
  if (counted > limit && preparedFilters.order === "random") {
    shufflePage = true;
    query = query.split(/\s+/).filter((token) => !/^order:random$/i.test(token)).join(" ");
    counted = countedSearchTerms(query);
  }
  if (counted > limit && preparedFilters.order && !shufflePage) {
    droppedOrder = preparedFilters.order;
    preparedFilters.order = "";
    // Rebuilding must retain ordfav; losing it would broaden a collection query.
    query = compose();
    counted = countedSearchTerms(query);
  }
  const localTags = localContentActive ? contentTags.filter(isLocalFilterableTag) : [];
  const localExcludeTags = localContentActive
    ? contentTags.filter(isLocalExcludableTag).map(token => token.replace(/^[-~]+/, '').toLowerCase())
    : [];
  const error = counted > limit
    ? (registered
      ? `D站 登录账号当前最多 ${limit} 个计数标签（按等级：Member=2，Gold=6）。请减少普通标签，或改用评级/时间/评分/收藏筛选。`
      : `D站 匿名搜索最多 ${limit} 个计数标签（普通标签与排序各占 1 个）。登录后上限按账号等级提升：Member 仍为 2，Gold 为 6。`)
    : null;
  return {
    query, filters: preparedFilters, droppedOrder, shufflePage,
    localTags, localExcludeTags, error, tagLimit: limit,
  };
}
