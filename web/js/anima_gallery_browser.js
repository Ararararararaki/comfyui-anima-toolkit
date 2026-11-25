import { uiText } from "./anima_node_i18n.js";
import { GalleryBrowseState, GalleryProgressStore, galleryBrowseKey, currentGalleryWorkflowId } from './anima_gallery_browse_state.js';
import { fetchGalleryPage } from './anima_gallery_page_fetch.js';
import { renderGalleryBrowseNavigation } from './anima_gallery_browse_navigation.js';
import { GallerySourceAdapter } from './anima_gallery_source_adapter.js';

/** Each widget composes its own request owner; no UI prototype is modified. */
export class GalleryController {
  constructor(ui, app, { sourceAdapter = new GallerySourceAdapter() } = {}) {
    this.ui = ui;
    this.app = app;
    this.sourceAdapter = sourceAdapter;
    this.source = null;
    this.epoch = 0;
    this.requestController = null;
    this.disposed = false;
    this.legacy = {
      renderPosts: ui.renderPostsLegacy,
      renderPagination: ui.renderPaginationLegacy,
      scrollMode: ui.scrollModeLegacy,
      handleGridResize: ui.handleGridResizeLegacy,
      scheduleAutoFill: ui.scheduleAutoFillLegacy,
      appendNextBatch: ui.appendNextBatchLegacy,
      openPixivPages: ui.openPixivPagesLegacy,
      closePixivPages: ui.closePixivPagesLegacy,
      dispose: ui.disposeLegacy,
      selectedGallerySelections: ui.selectedGallerySelectionsLegacy,
      rememberCardSelection: ui.rememberCardSelectionLegacy,
      setLoadedCardsSelected: ui.setLoadedCardsSelectedLegacy,
      scheduleMasonryLayout: ui.scheduleMasonryLayoutLegacy,
      applyActiveCategory: ui.applyActiveCategoryLegacy,
      galleryBatchLabel: ui.galleryBatchLabelLegacy,
      growPool: ui.growPoolLegacy,
      rebuildPool: ui.rebuildPoolLegacy,
    };
  }

  mount() {
    if (this.disposed) return this;
    galleryBrowserView.ensureBrowse(this.ui);
    return this;
  }

  update(options = {}) {
    if (this.disposed) return Promise.resolve();
    this.mount();
    this.source = this.ui.activeSourceId();
    return galleryBrowserView.search(this.ui, options);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    galleryBrowserView.dispose(this.ui);
  }
}

// View coordination consumes the widget's DOM ports and the existing state /
// navigation modules. It never installs methods or changes workflow widgets.
export const galleryBrowserView = {
  ensureBrowse(ui) {
    const owner = ui.galleryController;

    if (ui._browseInitialized) return;
    ui._browseInitialized = true;
    ui._browseEpoch = owner.epoch;
    ui._browsePages = [];
    ui._browsePostPages = new Map();
    ui._browseSelected = new Map();
    ui._browseSelectedPosts = new Map();
    ui._browseMode = ui.settings.galleryScrollMode;
    ui._browsePageHide = () => ui.saveBrowseProgress();
    window.addEventListener('pagehide', ui._browsePageHide);

  },
  browseStore(ui) {
    const app = ui.galleryController.app;

    const namespace = 'anima.gallery.progress.v1:' + currentGalleryWorkflowId(app, ui.node) + ':' + String(ui.node.id);
    if (ui._browseStore?.namespace !== namespace) {
      let storage;
      try { storage = localStorage; } catch { storage = null; }
      ui._browseStore = new GalleryProgressStore({ storage, namespace });
    }
    return ui._browseStore;

  },
  galleryBatchLabel(ui) {
    const old = ui.galleryController.legacy;
    return ui.browseState ? uiText(`第 ${ui.browseState.visiblePage} ${ui.browseState.pageNumbers ? "页" : "批"}`, `${ui.browseState.pageNumbers ? "Page" : "Batch"} ${ui.browseState.visiblePage}`) : old.galleryBatchLabel.call(ui);
  },
  browseActive(ui) {

    return !!ui.browseState && !ui.settings.activeCategory && !ui.pixivDetail && !ui.diffContext;

  },
  cancelBrowseRequest(ui) {
    const owner = ui.galleryController;

    owner.epoch += 1;
    ui._browseEpoch = owner.epoch;
    owner.requestController?.abort();
    owner.requestController = null;
    ui._browseBusy = ui._browseNavigating = false;
    ui.grid?.removeAttribute("aria-busy");
    ui.fillMoreBusy = false;
    ui._scrollLoading = false;
    ui.controller?.abort();
    ui.requestId += 1;

  },
  browseLocation(ui) {

    const state = ui.browseState;
    if (!state) return null;
    const anchor = ui.captureScrollAnchor();
    const page = anchor ? ui._browsePostPages.get(anchor.key) || state.visiblePage : state.visiblePage;
    return { page, anchor, pageLimit: state.pageLimit, cursor: state.cursorFor(page) ?? null,
      records: state.knownPages().filter(n => Math.abs(n - page) <= 6).map(n => ({page:n, cursor:state.cursorFor(n)})).filter(r => typeof r.cursor === 'string') };

  },
  saveBrowseProgress(ui) {

    clearTimeout(ui._browseSaveTimer);
    ui._browseSaveTimer = null;
    if (!ui.browseActive() || ui._browseRandom || ui._browseNavigating) return;
    const record = ui.browseLocation();
    if (record) (ui._browseProgressStore || ui.browseStore()).save(ui.browseState.key, record);

  },
  queueBrowseProgress(ui) {

    clearTimeout(ui._browseSaveTimer);
    ui._browseSaveTimer = setTimeout(() => ui.saveBrowseProgress(), 500);

  },
  browseSnapshot(ui) {

    const source = ui.activeSourceId();
    const query = String(ui.queryInput?.value ?? ui.queryWidget?.value ?? ui.settings.lastQuery ?? '').trim();
    return { source, query, filters: {...(source === 'danbooru' ? ui.settings.filters : ui.gallerySourceFilters(source))},
      limit: Number(ui.settings.limit) || 0,
      extra: { excluded: [...(ui.settings.excludeTags || [])], favorites: !!ui.settings.favoritesOnly,
        favoriteQuery: ui.settings.favoritesOnly ? ui.favoriteMeta?.query_tag || '' : '',
        pool: source==='civitai' ? {...ui.settings.civitaiPool} : null } };

  },
  async search(ui, options = {}) {
    const owner = ui.galleryController;
    const old = owner.legacy;
    ui.ensureBrowse();
    ui.saveBrowseProgress();
    ui.cancelBrowseRequest();
    if (ui.diffContext) {
      ui.browseState = null;
      return ui.searchDifference(options);
    }
    const snapshot = ui.browseSnapshot();
    const submittedInput = ui.queryInput?.value ?? ui.queryWidget?.value;
    ui.hideSuggestions();
    // 收藏模式自带查询范围（后端拼 ordfav:<uid>）：搜索框清空 + 没有筛选 token 时
    // currentQuery() 是空串，但请求**照样有意义**（= 看全部收藏）。不豁免就会在
    // 「清空筛选看全部收藏」这个动作上直接提示"请输入标签"并 return，点了没反应。
    const favoritesScope = snapshot.extra?.favorites === true && String(snapshot.extra?.favoriteQuery || '').trim() !== '';
    if (!snapshot.query && !favoritesScope && ((snapshot.source === 'pixiv' && snapshot.filters.ranking !== true) || (snapshot.source === 'danbooru' && !ui.currentQuery()))) {
      ui.setStatus(snapshot.source === 'pixiv' ? uiText(uiText("P站：请输入关键词后搜索", "Pixiv: enter keywords to search"), "Pixiv: enter keywords to search") : uiText(uiText("输入 Danbooru 标签后搜索", "Enter Danbooru tags to search"), "Enter Danbooru tags to search"));
      return;
    }
    const key = galleryBrowseKey(snapshot);
    const random = snapshot.source === 'danbooru' && /order:random/.test(ui.currentQuery());
    const progressStore = ui.browseStore();
    // resetPage =「这是一次新查询 / 用户显式要回第一页」，force =「连来源页也重取」。
    // 2026-10-19 修复：这里以前只认 force，于是 `resetPage` 是个**死选项** —— widget 里
    // 十几处 `search({ resetPage: true })`（排序、筛选项、排除标签、换源、登录、初始搜索）
    // 的"回第 1 页"意图全部落空，请求照样从 localStorage 里捞出上次的页（实测第 4 页）。
    const wantsReset = options.resetPage === true;
    const saved = !options.force && !wantsReset && !random ? progressStore.load(key) : null;
    // 归零要连旧进度一起丢掉：否则下一次不带 resetPage 的搜索（如列数变化重取当前页）
    // 会把刚刚被放弃的旧页重新捞回来。
    if (wantsReset) progressStore.remove(key);
    const previous = ui.browseState;
    const state = new GalleryBrowseState({pageLimit:saved?.pageLimit || (snapshot.source === 'pixiv' ? 30 : Math.max(1, Number(ui.resolveLimit()) || 30)), pageNumbers:ui.pageMode(snapshot.source)});
    state.reset({key});
    if (saved) {
      for (const r of saved.records || []) state.cursors.set(r.page, r.cursor);
      if (typeof saved.cursor === 'string') state.cursors.set(saved.page, saved.cursor);
    }
    let target = saved && (state.pageNumbers || state.cursorFor(saved.page) !== undefined) ? saved.page : 1;
    const epoch = owner.epoch;
    const controller = new AbortController();
    owner.requestController = controller;
    ui._browseBusy = ui._browseNavigating = true;
    ui.setStatus(saved ? uiText(uiText("正在恢复上次浏览位置…", "Restoring your last position\u2026"), "Restoring your last position\u2026") : uiText(uiText("正在搜索：", "Searching: "), "Searching: ") + snapshot.query);
    ui.grid?.setAttribute('aria-busy', 'true');
    const valid = () => !ui.disposed && epoch === owner.epoch;
    try {
      let result = await fetchGalleryPage(ui, {...snapshot,page:target,cursor:state.cursorFor(target) ?? '',limit:state.pageLimit,force:!!options.force,allowFuzzy:target===1},controller.signal);
      if (!valid()) return;
      // 收藏模式的本地筛选会把整页滤空（命中率天然低）：这不是「已到底」。
      // 先自动往后试几页，否则用户看到一片空且翻不动（G2）。
      // 有 saved（localStorage 浏览记录）时同样会「本地筛空 + 非到底」（R1/R4）：
      // 旧条件带 `!saved &&`，于是这条路径把旧图清空还说「已接着上次的位置浏览」。
      if (!result.posts.length && result.exhausted === false && Number(result.localExcluded) > 0) {
        const basePage = target;
        const baseResult = result;
        for (let attempt = 1; attempt <= 3 && result.exhausted === false && !result.posts.length; attempt += 1) {
          const nextPage = basePage + attempt;
          if (!state.pageNumbers && state.cursorFor(nextPage) === undefined) break;
          const probe = await fetchGalleryPage(ui, {...snapshot,page:nextPage,cursor:state.cursorFor(nextPage) ?? '',limit:state.pageLimit,allowFuzzy:false},controller.signal);
          if (!valid()) return;
          state.putPage(nextPage,{...probe,cursor:probe.cursor ?? state.cursorFor(nextPage) ?? '',exhausted:probe.exhausted ?? !probe.posts.length});
          result = probe;
          target = nextPage;
        }
        // 首轮探测页也要入缓存，否则回翻第 1 页还得重发请求（R7）。
        if (target !== basePage) state.putPage(basePage, {...baseResult, cursor:baseResult.cursor ?? state.cursorFor(basePage) ?? '', exhausted:false});
        // 收藏模式也走这里，但收尾文案要换（见下）：本地筛掉整页时"保留原图、可继续翻"是既有
        // 契约（tests/test_gallery_page_fetch.mjs:305 钉住了 posts 保留 + "没有符合筛选"），
        // 唯一的问题是老文案不说是哪个筛选词、也没有出路 —— 那两处在这个分支里补齐。
        if (!result.posts.length && ui.posts.length) {
          // 找了几页仍无命中：保留原图与位置，但本页不记成末页，下一页/滚动仍可继续。
          state.putPage(target,{...result,cursor:result.cursor ?? state.cursorFor(target) ?? '',exhausted:false});
          ui.page = target;
          if (typeof ui.renderPagination === 'function') ui.renderPagination();
          // 探测结果必须提交：否则「继续看下一页」会用上次成功的旧快照（丢掉筛选词），
          // 而 browseActive() 依赖 ui.browseState，不提交就点了没反应（B11a/b/c）。
          ui.browseState = state;
          ui._browseProgressStore = progressStore;
          ui._browseSnapshot = {...snapshot, query: result.query};
          ui._browseRandom = random;
          state.setVisiblePage(target);
          ui.settings.activeCategory = '';
          ui.pixivDetail = null;
          ui.sourcePool = null;
          ui._searchSnapshot = null;
          ui.pixivReturnAnchor = null;
          ui.fillMoreExhausted = false;
          ui.syncReturnButton();
          ui.saveSettings();
          // 收藏模式：说清"筛的是哪个词"，并给一键清空筛选的出路（旧文案只报"没结果"，用户
          // 完全看不出是搜索框里的词把收藏滤空了）。非收藏模式逐字保持原句。
          if (snapshot.extra?.favorites === true) {
            const filterText = String(snapshot.query || '').trim();
            ui.setStatus(
              filterText
                ? uiText(`本页没有符合筛选条件的收藏（筛的是「${filterText}」），已保留原来的图片和位置；可以继续看下一页，或清空筛选看全部收藏`, `No favorites match the filters on this page (filtering by "${filterText}"). Previous images and position kept; continue to the next page, or clear the filter to see all favorites.`)
                : uiText("本页没有符合筛选条件的收藏，已保留原来的图片和位置；可以继续看下一页", "No favorites match the filters on this page. Previous images and position kept; continue to the next page."),
              'warning',
              filterText ? {
                label: uiText('清空筛选看全部收藏', 'Clear filters, show all favorites'),
                onClick: () => {
                  ui.setQuery?.('');
                  if (typeof ui.syncQueryWidget === 'function') ui.syncQueryWidget();
                  void ui.search({resetPage: true, force: true});
                },
              } : null,
            );
            return;
          }
          ui.setStatus(uiText(uiText("本页没有符合筛选条件的图片，已保留原来的图片和位置；可以继续看下一页", "No images match the filters on this page. Previous images and position kept; continue to the next page."), "No images match the filters on this page. Previous images and position kept; continue to the next page."), 'warning');
          return;
        }
      }
      // ── 「我的收藏」+ 0 结果（2026-10-19 修复）──────────────────────────────────────────
      // 这是**合法空集**（账号里确实没有匹配的收藏），不是"这一页恰好没结果"。旧实现落到下面的
      // 通用分支：①保留上一页卡片（用户以为那些就是收藏）②页码停在旧值「第 4 页」
      // ③只说"这一页没有结果"，看不出是搜索框里的筛选词把收藏滤空了。
      // 实测复现：筛选词 elaina_(majo_no_tabiabi) + 账号 7 张收藏（无一带该标签）⇒ 0 结果。
      if (snapshot.extra?.favorites === true && !result.posts.length) {
        // 收藏总数**未知时不能写数字**：以前 `Number(ui.favoriteTotal) || 0` 会把"没读到"
        // 说成"你的 0 张收藏里没有匹配…"——用户会以为自己收藏被清空了。
        const rawTotal = ui.favoriteTotal;
        const collected = typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : null;
        const filterText = String(snapshot.query || '').trim();
        // 收藏范围本身就是一个"查询"：有筛选词时是「收藏 ∩ 筛选词」，没筛选词时是「全部收藏」。
        const reason = filterText
          ? (collected === null
            ? uiText(`你的收藏里没有匹配「${filterText}」的图（收藏总数这次没读到）—— 搜索框的筛选词会在收藏范围上再过滤一遍`, `None of your favorites match "${filterText}" (the favorite count could not be read this time) — the search box filters on top of the favorite scope`)
            : uiText(`你的 ${collected} 张收藏里没有匹配「${filterText}」的图 —— 搜索框的筛选词会在收藏范围上再过滤一遍`, `None of your ${collected} favorites match "${filterText}" — the search box filters on top of the favorite scope`))
          : (collected === 0
            ? uiText(`账号里还没有收藏（0 张）—— 在任意 D站 卡片的 ☆ 上点一下就能收藏到账号`, `This account has no favorites yet (0) — click ☆ on any Danbooru card to favorite it`)
            : (collected === null
              ? uiText(`收藏范围这次没有返回任何卡片（收藏总数没读到）—— 可以点「重试」再拉一次`, `The favorite scope returned no cards this time (the favorite count could not be read) — try again`)
              : uiText(`账号里记着 ${collected} 张收藏，但这次请求没有返回任何卡片 —— 可以点「重试」再拉一次`, `The account has ${collected} favorites, but this request returned no cards — try again`)));
        try {
          // 探测（本地筛空的降级路径）可能把 target 推到第 2..4 页。合法空集必须回到第 1 页：
          // 显示"你的 N 张收藏里没有匹配…"却把页码停在「第 4 页」是自相矛盾的误导。
          target = 1;
          state.putPage(target, {...result, cursor: result.cursor ?? state.cursorFor(target) ?? '', exhausted: result.exhausted ?? true});
        } catch {
          // 缓存上限兜不住（极少见）：退到单页状态，保证页码能落在 1 而不是停在旧值。
          state.reset({key});
          target = 1;
          state.putPage(1, {...result, cursor: result.cursor ?? '', exhausted: true});
        }
        // 提交状态是必须的：不提交 ⇒ browseActive() 为假、页码继续用旧 state.visiblePage，
        // 且「继续看下一页」还会拿上一次成功的旧快照（丢掉筛选词）。
        ui.browseState = state;
        ui._browseProgressStore = progressStore;
        ui._browseSnapshot = {...snapshot, query: result.query};
        ui._browseRandom = random;
        state.setVisiblePage(target);
        // 页码显式落到 target：不能只依赖 renderPagination 回写（它在重建卡片之后才跑，
        // 中间任何一次读 ui.page 的地方都会看到旧页码「第 4 页」）。
        ui.page = target;
        ui.settings.activeCategory = '';
        ui.pixivDetail = null;
        ui.sourcePool = null;
        ui._searchSnapshot = null;
        ui.pixivReturnAnchor = null;
        ui.fillMoreExhausted = result.exhausted !== false;
        ui.syncReturnButton?.();
        ui.saveSettings();
        // 清掉上一页残留卡片：合法 0 结果不能留着上一组图当"你的收藏"。
        ui.showBrowseWindow(target, {preserve: false, append: false});
        // 网格里的空态占位也写成人话，跟状态条一致（原来只会显示"没有可显示的图片"）。
        const emptyNode = ui.grid?.querySelector?.('.adg-empty');
        if (emptyNode) emptyNode.textContent = reason;
        ui.setStatus(
          // 只有真读到总数才报张数；没读到就不许编一个"0 张"出来。
          filterText
            ? (collected === null ? `${reason}。点「清空筛选看全部收藏」可看全部收藏。` : `${reason}。点「清空筛选看全部收藏」可看全部 ${collected} 张。`)
            : reason,
          'warning',
          // 可操作出路：一键清空筛选词并重新在收藏范围内搜索（不是让用户自己去找搜索框）。
          filterText ? {
            label: uiText('清空筛选看全部收藏', 'Clear filters, show all favorites'),
            onClick: () => {
              ui.setQuery?.('');
              if (typeof ui.syncQueryWidget === 'function') ui.syncQueryWidget();
              void ui.search({resetPage: true, force: true});
            },
          } : {
            // 没有筛选词却 0 结果（且总数已知/未知两种情况）：给"重试"，不然用户只能干等。
            label: uiText('重试', 'Retry'),
            onClick: () => { void ui.search({resetPage: true, force: true}); },
          },
        );
        return;
      }
      if (!saved?.anchor && !result.posts.length && ui.posts.length && result.exhausted !== false) {
        ui.setStatus(uiText(uiText("这一页没有结果，已保留原来的图片和位置；可以重试或从头看", "No results on this page. Previous images and position kept; retry or start over."), "No results on this page. Previous images and position kept; retry or start over."), 'warning');
        return;
      }
      if (!state.putPage(target,{...result,cursor:result.cursor ?? state.cursorFor(target) ?? '',exhausted:result.exhausted ?? !result.posts.length})) throw new Error(uiText(uiText("该页图片数量超出缓存上限", "The page exceeds the image cache limit"), "The page exceeds the image cache limit"));
      let restorePage = target;
      let updated = false;
      if (saved?.anchor && !result.posts.some(post => ui.postKeyOf(post) === saved.anchor.key)) {
        for (const n of [target-1,target+1]) {
          if (n < 1 || (!state.pageNumbers && state.cursorFor(n) === undefined)) continue;
          try {
            const nearby = await fetchGalleryPage(ui,{...snapshot,page:n,cursor:state.cursorFor(n)||'',limit:state.pageLimit},controller.signal);
            if (!valid()) return;
            if (nearby.posts.length) state.putPage(n,{...nearby,cursor:nearby.cursor ?? state.cursorFor(n) ?? ''});
            if (nearby.posts.some(post => ui.postKeyOf(post) === saved.anchor.key)) {restorePage=n; break;}
          } catch (error) { if (error.name === 'AbortError') throw error; }
        }
        updated = ![...state.pages.values()].some(e => e.posts.some(post => ui.postKeyOf(post) === saved.anchor.key));
      }
      if (!valid()) return;
      if (!state.getPage(restorePage)?.posts.length && ui.posts.length && result.exhausted !== false) {ui.setStatus(uiText("记录页暂时没有结果，已保留原图片和位置；可从头看或重试", "The saved page has no results. Previous images and position kept; retry or start over."), "warning");return;}
      // Query preparation (quota/fuzzy correction) is committed only after success.
      if (snapshot.source === 'danbooru') ui.settings.filters = result.settings.filters;
      ui.settings.lastQuery = result.query;
      ui.settings.sourceQueries = {...ui.settings.sourceQueries,[snapshot.source]:result.query};
      // Results belong to the submitted search; a newer input is still a draft.
      // Avoid rewriting even identical input: assigning .value resets the caret.
      const liveInput = ui.queryInput?.value ?? ui.queryWidget?.value;
      if (liveInput === submittedInput && liveInput !== result.query && !ui._queryComposing) ui.setQuery(result.query);
      if (result.account.registered != null) ui.registered = result.account.registered;
      if (result.account.tag_limit != null) ui.tagLimitValue = result.account.tag_limit;
      ui.settings.activeCategory = '';
      ui.pixivDetail = null;
      ui.sourcePool = null;
      ui._searchSnapshot = null;
      ui.pixivReturnAnchor = null;
      ui.browseState = state;
      ui._browseProgressStore = progressStore;
      ui._browseSnapshot = {...snapshot,query:result.query};
      ui._browseRandom = random;
      state.setVisiblePage(restorePage);
      ui.fillMoreExhausted = false;
      ui.syncReturnButton();
      ui.filterControls?.refresh();
      ui.saveSettings();
      ui.showBrowseWindow(restorePage);
      if (!saved?.anchor || updated || !ui.restoreScrollAnchor(saved.anchor)) ui.scrollToBrowsePage(restorePage);
      ui.setStatus(updated ? uiText(uiText("搜索结果已更新，已回到记录页顶部", "Results updated; returned to the top of the saved page"), "Results updated; returned to the top of the saved page") : (saved ? uiText(uiText("已接着上次的位置浏览 · ", "Resumed browsing \u00b7 "), "Resumed browsing \u00b7 ") + ui.galleryBatchLabel() : result.status));
      // Auto-match operates on committed cards; older search responses never reach it.
      if (random) ui.rememberRandomResults(ui.currentQuery());
      void ui.autoMatchPixiv(result.posts);
    } catch (error) {
      if (valid() && error.name !== 'AbortError') ui.setStatus(uiText(uiText("搜索失败，已保留原图片和位置：", "Search failed; previous images and position kept: "), "Search failed; previous images and position kept: ") + error.message, 'error');
      if (valid()) ui.browseState = previous;
    } finally {
      if (valid()) {
        ui._browseBusy = ui._browseNavigating = false;
        ui.grid?.removeAttribute('aria-busy');
        ui.renderPagination();
        if (ui.browseState === state) { ui.saveBrowseProgress(); ui.scheduleScrollFill(); }
      }
    }

  },
  showBrowseWindow(ui, page, {preserve=false, append=false}={}) {

    const state = ui.browseState;
    ui._browsePages = state.windowPages(page,{continuous:ui.settings.galleryScrollMode==='infinite'});
    ui._browsePostPages = new Map();
    const seen = new Set();
    ui.posts = [];
    const groups = new Map();
    for (const entry of ui._browsePages) {
      for (const [key,pages] of entry.groups || []) groups.set(key,pages);
      for (const post of entry.posts) {
        const key = ui.postKeyOf(post);
        if (seen.has(key)) continue;
        seen.add(key);
        ui._browsePostPages.set(key,entry.page);
        ui.posts.push(post);
      }
    }
    ui.pixivPageGroups = groups.size ? groups : null;
    ui.renderPosts({preserveScroll:preserve,appendOnly:append});
    ui.renderPagination();

  },
  scrollToBrowsePage(ui, page) {

    const marker = [...(ui.grid?.querySelectorAll('.adg-page-boundary') || [])].find(el => Number(el.dataset.page)===page);
    if (ui.grid) ui.grid.scrollTop = Math.max(0, Number.parseFloat(marker?.style.top) || 0);
    ui.browseState?.setVisiblePage(page);
    ui.page = page;
    ui.renderPagination();

  },
  async navigateBrowse(ui, page, {anchor=null,returning=false,start=false}={}) {
    const owner = ui.galleryController;

    const state = ui.browseState;
    page = Number(page);
    if (!ui.browseActive() || !Number.isSafeInteger(page) || page<1) return false;
    if (!state.pageNumbers && state.cursorFor(page) === undefined) {ui.setStatus(uiText(uiText("只能定位已访问或已有游标的批次", "Only visited batches or batches with a cursor can be opened"), "Only visited batches or batches with a cursor can be opened"),'warning'); return false;}
    const before = ui.browseLocation();
    ui.saveBrowseProgress();
    ui.cancelBrowseRequest();
    state.beginNavigation();
    const token=state.token(), epoch=owner.epoch;
    const valid=()=>!ui.disposed && state===ui.browseState && state.isCurrent(token) && epoch===owner.epoch;
    ui._browseNavigating=true;
    try {
      let entry = !start ? state.getPage(page) : null;
      if (!entry) {
        ui._browseBusy=true;
        const controller=new AbortController(); owner.requestController=controller;
        ui.setStatus(uiText('正在定位第 '+page+(state.pageNumbers?' 页…':' 批…'), 'Going to '+(state.pageNumbers?'page ':'batch ')+page+'…'));
        ui.grid?.setAttribute('aria-busy','true');
        const result=await fetchGalleryPage(ui,{...ui._browseSnapshot,page,cursor:state.cursorFor(page)||'',limit:state.pageLimit,force:start},controller.signal);
        if (!valid()) return false;
        if (!result.posts.length && result.exhausted !== false) {
          if (result.exhausted) {
            if (page === state.visiblePage + 1) {
              const last = state.getPage(state.visiblePage);
              if (last) last.exhausted = true;
              ui.fillMoreExhausted = true;
              ui.renderPagination();
            }
            ui.setStatus(result.status);
          } else ui.setStatus(uiText(uiText("这一页没有结果，已保留原图片和位置；可再次定位重试", "No results. Previous images and position kept; retry navigation."), "No results. Previous images and position kept; retry navigation."),'warning');
          return false;
        }
        entry=state.putPage(page,{...result,cursor:result.cursor ?? state.cursorFor(page) ?? ''});
        if (!entry) throw new Error(uiText(uiText("该页图片数量超出缓存上限", "The page exceeds the image cache limit"), "The page exceeds the image cache limit"));
      }
      if (!valid()) return false;
      if (start) state.returnLocation=null;
      else if (!returning) state.returnLocation=before;
      if (!entry.posts.length && !entry.exhausted) {
        // A filtered ranking page is still a valid position, with a next page.
        // Keep the mounted cards and scroll while advancing the navigation.
        state.setVisiblePage(page);
        ui.page=page;
        ui.fillMoreExhausted=false;
        ui.renderPagination();
        ui.setStatus(uiText('第 '+page+' 页作品已被筛选隐藏，可继续下一页', 'Filters hide all works on page '+page+'; continue to the next page'));
        return true;
      }
      // Cached cards already mounted need only a scroll; detached pages use a bounded window.
      if (!ui._browsePages.some(e=>e.page===page) || ui.settings.galleryScrollMode==='pager' || start) ui.showBrowseWindow(page);
      ui.scrollToBrowsePage(page);
      if (anchor) ui.restoreScrollAnchor(anchor);
      ui.page=page;
      state.setVisiblePage(page);
      ui.fillMoreExhausted=false;
      ui.renderPagination();
      ui.setStatus(uiText(uiText("已定位 · ", "Opened \u00b7 "), "Opened \u00b7 ")+ui.galleryBatchLabel());
      ui.grid?.focus?.({preventScroll:true});
      return true;
    } catch(error) {
      if(valid() && error.name!=='AbortError') ui.setStatus(uiText(uiText("定位失败，已保留原图片和位置：", "Navigation failed; previous images and position kept: "), "Navigation failed; previous images and position kept: ")+error.message,'error');
      return false;
    } finally {
      if(valid()) {ui._browseBusy=ui._browseNavigating=false;ui.grid?.removeAttribute('aria-busy');ui.saveBrowseProgress();ui.scheduleScrollFill();}
    }

  },
  updateBrowseVisible(ui) {

    if(!ui.browseActive() || ui._browseNavigating) return;
    const state=ui.browseState;
    const top=Number(ui.grid.scrollTop)||0;
    let page=ui._browsePages[0]?.page || state.visiblePage;
    for(const marker of ui.grid.querySelectorAll('.adg-page-boundary')) {
      if((Number.parseFloat(marker.style.top)||0)<=top+2) page=Number(marker.dataset.page);
    }
    if(page!==state.visiblePage) {state.setVisiblePage(page);ui.page=page;ui.renderPagination();}
    ui.queueBrowseProgress();

  },
  async appendNextBatch(ui) {
    const owner = ui.galleryController;
    const old = owner.legacy;

    if(!ui.browseActive()) return old.appendNextBatch.call(ui);
    if(ui._browseBusy || ui._browseNavigating || ui.fillMoreExhausted || (!ui.posts.length && ui.browseState?.getPage(ui.browseState.visiblePage)?.exhausted !== false)) return false;
    const state=ui.browseState;
    const last=Math.max(ui._browsePages.at(-1)?.page || 1,state.visiblePage);
    const page=last+1;
    if(!state.pageNumbers && state.cursorFor(page)===undefined) {ui.fillMoreExhausted=true;return false;}
    const epoch=owner.epoch, token=state.token();
    const valid=()=>!ui.disposed && ui.browseActive() && state===ui.browseState && epoch===owner.epoch && state.isCurrent(token);
    ui._browseBusy=ui.fillMoreBusy=true;
    try {
      let entry=state.getPage(page);
      if(!entry) {
        const controller=new AbortController();owner.requestController=controller;
        const result=await fetchGalleryPage(ui,{...ui._browseSnapshot,page,cursor:state.cursorFor(page)||'',limit:state.pageLimit},controller.signal);
        if(!valid()) return false;
        if((!result.posts.length && result.exhausted !== false) || (result.posts.length && result.posts.every(post=>ui._browsePostPages.has(ui.postKeyOf(post))))) {
          if (result.exhausted) {
            const lastEntry = state.getPage(last);
            if (lastEntry) lastEntry.exhausted = true;
            ui.renderPagination();
          }
          ui.fillMoreExhausted=true;ui.setStatus(result.exhausted ? result.status : uiText(uiText("已到当前结果末尾", "End of current results"), "End of current results"));return false;
        }
        entry=state.putPage(page,{...result,cursor:result.cursor ?? state.cursorFor(page) ?? ''});
        if(!entry) throw new Error(uiText(uiText("该页图片数量超出缓存上限", "The page exceeds the image cache limit"), "The page exceeds the image cache limit"));
      }
      if(!valid()) return false;
      ui.showBrowseWindow(state.visiblePage,{preserve:true,append:true});
      if(!entry.posts.length) ui.setStatus(uiText('第 '+page+' 页作品已被筛选隐藏，可继续下一页', 'Filters hide all works on page '+page+'; continue to the next page'));
      if(ui._browseRandom)ui.rememberRandomResults(ui.currentQuery());
      return ui._browsePages.some(e=>e.page===page);
    } catch(error) {
      if(valid() && error.name!=='AbortError') ui.setStatus(uiText(uiText("加载失败，图片和位置已保留；继续滚动可重试：", "Loading failed; images and position kept. Scroll to retry: "), "Loading failed; images and position kept. Scroll to retry: ")+error.message,'error');
      return false;
    } finally {if(valid()) ui._browseBusy=ui.fillMoreBusy=false;}

  },
  growPool(ui, ...args) {
    const old = ui.galleryController.legacy;
    return ui.browseActive() ? ui.appendNextBatch() : old.growPool.call(ui,...args);
  },
  rebuildPool(ui) {
    const old = ui.galleryController.legacy;
    return ui.browseState ? ui.search({resetPage:true,force:true}) : old.rebuildPool.call(ui);
  },
  scrollMode(ui) {
    const old = ui.galleryController.legacy;
    return ui.browseActive() ? ui.settings.galleryScrollMode==='infinite' : old.scrollMode.call(ui);
  },
  renderPagination(ui) {
    const old = ui.galleryController.legacy;

    if(!ui.browseActive()) return old.renderPagination.call(ui);
    const state=ui.browseState;
    if(ui._browseMode!==ui.settings.galleryScrollMode) {
      const location=ui.browseLocation();
      ui._browseMode=ui.settings.galleryScrollMode;
      if(location) {ui.showBrowseWindow(location.page);if(location.anchor)ui.restoreScrollAnchor(location.anchor);}
      return;
    }
    ui.page=state.visiblePage;
    const last=state.getPage(state.visiblePage);
    renderGalleryBrowseNavigation(ui.pagination,{page:state.visiblePage,pageNumbers:state.pageNumbers,knownPages:state.knownPages(),
      canNext:state.pageNumbers ? !last?.exhausted : state.cursorFor(state.visiblePage+1)!==undefined,
      hasReturn:!!state.returnLocation,
      onNavigate:page=>void ui.navigateBrowse(page),
      onStart:()=>void ui.navigateBrowse(1,{start:true}),
      onReturn:()=>{const r=state.returnLocation;if(r)void ui.navigateBrowse(r.page,{anchor:r.anchor,returning:true});}});

  },
  handleGridResize(ui) {
    if (ui.workspacePaused) return;
    if (ui.workspaceTransition || ui.workspaceAwaitingScroll) { ui.scheduleMasonryLayout(); return; }
    const old = ui.galleryController.legacy;

    if(!ui.browseState) return old.handleGridResize.call(ui);
    ui.scheduleMasonryLayout();
    ui.scheduleScrollFill();

  },
  scheduleMasonryLayout(ui) {
    if (ui.workspacePaused) return;
    const old = ui.galleryController.legacy;

    if(!ui.browseActive()) return old.scheduleMasonryLayout.call(ui);
    if(ui.masonryLayoutFrame || !ui.grid) return;
    const anchor=ui.captureScrollAnchor();
    ui.masonryLayoutFrame=requestAnimationFrame(()=>{ui.masonryLayoutFrame=null;ui.applyMasonryLayout();if(anchor)ui.restoreScrollAnchor(anchor);});

  },
  scheduleAutoFill(ui) {
    const old = ui.galleryController.legacy;
    if(!ui.browseState) old.scheduleAutoFill.call(ui);
  },
  renderPosts(ui, options) {
    const old = ui.galleryController.legacy;

    ui.ensureBrowse();
    ui.captureBrowseSelections();
    ui._browseRendering = true;
    try {old.renderPosts.call(ui,options);} finally {ui._browseRendering=false;}
    ui.restoreBrowseSelections();
    if(ui.browseActive() && ui._postKeyIndex) {
      const keep=new Map(ui._browseSelectedPosts);
      for(const entry of ui.browseState.pages.values()) for(const post of entry.posts) keep.set(ui.postKeyOf(post),post);
      for(const post of ui.displayPosts()) keep.set(ui.postKeyOf(post),post);
      ui._postKeyIndex=keep;
    }

  },
  captureBrowseSelections(ui) {

    if(!ui._browseSelected) return;
    for(const card of ui.grid?.querySelectorAll('.adg-card.is-selected') || []) {
      const key=ui.selectionKey(card);
      ui._browseSelected.set(key,ui.selectionFromCard(card));
      const post=ui.displayPosts().find(p=>ui.postKeyOf(p)===key);
      if(post)ui._browseSelectedPosts.set(key,post);
      if(!ui.selectionOrder.includes(key)) ui.selectionOrder.push(key);
    }

  },
  restoreBrowseSelections(ui) {

    for(const card of ui.grid?.querySelectorAll('.adg-card') || []) {
      const selected=ui._browseSelected?.has(ui.selectionKey(card)) || false;
      card.classList.toggle('is-selected',selected);
      card.querySelector('.adg-card-select')?.setAttribute('aria-pressed',String(selected));
    }

  },
  selectionKey(ui, card) {
    return String(card?.dataset?.postKey || card?.dataset?.postId || card?.dataset?.imageUrl || '').trim();
  },
  rememberCardSelection(ui, card, selected) {
    const old = ui.galleryController.legacy;

    ui.ensureBrowse();
    old.rememberCardSelection.call(ui,card,selected);
    const key=ui.selectionKey(card);
    if(selected){ui._browseSelected.set(key,ui.selectionFromCard(card));const post=ui.displayPosts().find(p=>ui.postKeyOf(p)===key);if(post)ui._browseSelectedPosts.set(key,post);}
    else {ui._browseSelected.delete(key);ui._browseSelectedPosts.delete(key);}

  },
  selectedGallerySelections(ui) {

    ui.ensureBrowse();
    ui.captureBrowseSelections();
    const live=new Map([...(ui.grid?.querySelectorAll('.adg-card') || [])].map(card=>[ui.selectionKey(card),card]));
    if(!ui._browseRendering) for(const [key,card] of live) if(!card.classList.contains('is-selected')) ui._browseSelected.delete(key);
    ui.selectionOrder=[...new Set(ui.selectionOrder)].filter(key=>ui._browseSelected.has(key));
    for(const key of ui._browseSelectedPosts.keys()) if(!ui._browseSelected.has(key)) ui._browseSelectedPosts.delete(key);
    return ui.selectionOrder.map(key=>{
      const selection=ui._browseSelected.get(key), post=ui._browseSelectedPosts.get(key);
      if(!post) return ui.settings.promptOutputEnabled === false ? {...selection,prompt:""} : selection;
      const built=ui.buildPromptForPost(post);
      const edit=ui.promptEdits.get(key) || ui.promptEdits.get(String(post.id || ""));
      return {...selection,prompt:ui.settings.promptOutputEnabled===false ? "" : String(edit?.prompt ?? built.prompt ?? ""),tags:edit?.tags || built.tags,prompt_groups:built.groups};
    }).filter(s=>s.image_url);

  },
  setLoadedCardsSelected(ui, selected) {
    const old = ui.galleryController.legacy;

    ui.ensureBrowse();
    if(!selected)ui._browseSelected.clear();
    old.setLoadedCardsSelected.call(ui,selected);

  },
  openPixivPages(ui, post) {
    const old = ui.galleryController.legacy;

    ui.saveBrowseProgress();ui.cancelBrowseRequest();
    old.openPixivPages.call(ui,post);

  },
  closePixivPages(ui) {
    const old = ui.galleryController.legacy;
    old.closePixivPages.call(ui);ui.renderPagination();ui.queueBrowseProgress();
  },
  applyActiveCategory(ui, ...args) {
    const old = ui.galleryController.legacy;
    ui.saveBrowseProgress();ui.cancelBrowseRequest();return old.applyActiveCategory.apply(ui,args);
  },
  dispose(ui) {
    const old = ui.galleryController.legacy;

    ui.saveBrowseProgress();ui.cancelBrowseRequest();
    clearTimeout(ui._browseSaveTimer);
    window.removeEventListener('pagehide',ui._browsePageHide);
    old.dispose.call(ui);

  },
};
