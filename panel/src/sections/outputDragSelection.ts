import { useOutputStore } from '../store/outputStore'
import { computeMasonryLayout } from '../components/masonry'

export interface OutputGridGeometry {
  cols: number
  gap: number
  cardW: number
}

export interface OutputDragSelectionOptions {
  getGridGeometry: (width: number) => OutputGridGeometry
  onSelectionChanged: () => void
  getCardRects?: (grid: HTMLElement) => Map<string, { left: number; top: number; width: number; height: number }>
}

let initialized = false

/**
 * Outputs 框选状态机。网格模式以“内容坐标”锚定起点，因此按住鼠标并用滚轮跨行时，
 * 起始图片不会随 scrollTop 平移出选区；滚动可以一直扩展到数据末尾。
 */
export function initOutputDragSelection(options: OutputDragSelectionOptions): void {
  if (initialized) return
  initialized = true

  let pointerId = -1
  let pressClientX = 0, pressClientY = 0
  let startContentX = 0, startContentY = 0
  let currentClientX = 0, currentClientY = 0
  let dragGrid: HTMLElement | null = null
  let additiveSelection = false
  let selectionAtStart = new Set<string>()
  let rectEl: HTMLElement | null = null
  let justBoxed = false
  let previousSelectionStyle = ''
  let previousWebkitSelectionStyle = ''

  /**
   * 瀑布流框选：直接用与渲染相同的列填充布局反查「矩形覆盖了哪些卡」。
   * 布局带缓存（同 files 引用 + 几何不变时复用），拖拽逐帧调用开销可忽略。
   */
  function getGridCardIdsInRect(l: number, t: number, r: number, b: number, grid: HTMLElement): string[] {
    const state = useOutputStore.getState()
    if (grid.clientWidth <= 0) return []
    const geom = options.getGridGeometry(grid.clientWidth)
    const files = state.filteredFiles
    if (files.length === 0) return []
    if (options.getCardRects) {
      return [...options.getCardRects(grid)].filter(([, box]) => l < box.left + box.width && r > box.left && t < box.top + box.height && b > box.top).map(([id]) => id)
    }
    const layout = computeMasonryLayout(files, geom.cols, geom.cardW, geom.gap)
    const ids: string[] = []
    for (let i = 0; i < files.length; i++) {
      const x = layout.lefts[i]
      const y = layout.tops[i]
      const w = layout.widths[i]
      const h = layout.heights[i]
      if (l < x + w && r > x && t < y + h && b > y) ids.push(files[i].id)
    }
    return ids
  }

  function getListCardIdsInRect(l: number, t: number, r: number, b: number, grid: HTMLElement, viewport: DOMRect): string[] {
    const ids: string[] = []
    const offsetX = grid.scrollLeft - viewport.left, offsetY = grid.scrollTop - viewport.top
    grid.querySelectorAll<HTMLElement>('.outputs-list-card[data-id]').forEach(el => {
      const cr = el.getBoundingClientRect()
      const cardL = cr.left + offsetX, cardT = cr.top + offsetY
      const cardR = cr.right + offsetX, cardB = cr.bottom + offsetY
      if (l < cardR && r > cardL && t < cardB && b > cardT) {
        ids.push(el.dataset.id!)
      }
    })
    return ids
  }

  function applySelectedIds(ids: string[]): void {
    const next = additiveSelection ? new Set([...selectionAtStart, ...ids]) : new Set(ids)
    const prev = useOutputStore.getState().selectedIds
    if (prev.size === next.size && Array.from(next).every(id => prev.has(id))) return
    useOutputStore.setState({ selectedIds: next })
    options.onSelectionChanged()
  }

  function updateDragSelection(): void {
    if (!dragGrid || !rectEl) return
    const gridRect = dragGrid.getBoundingClientRect()
    const currentContentX = currentClientX - gridRect.left + dragGrid.scrollLeft
    const currentContentY = currentClientY - gridRect.top + dragGrid.scrollTop
    const l = Math.min(startContentX, currentContentX)
    const t = Math.min(startContentY, currentContentY)
    const r = Math.max(startContentX, currentContentX)
    const b = Math.max(startContentY, currentContentY)

    const startClientX = gridRect.left + startContentX - dragGrid.scrollLeft
    const startClientY = gridRect.top + startContentY - dragGrid.scrollTop
    const clampX = (x: number) => Math.max(gridRect.left, Math.min(gridRect.right, x))
    const clampY = (y: number) => Math.max(gridRect.top, Math.min(gridRect.bottom, y))
    const visualL = Math.min(clampX(startClientX), clampX(currentClientX))
    const visualT = Math.min(clampY(startClientY), clampY(currentClientY))
    const visualR = Math.max(clampX(startClientX), clampX(currentClientX))
    const visualB = Math.max(clampY(startClientY), clampY(currentClientY))
    rectEl.style.left = visualL + 'px'
    rectEl.style.top = visualT + 'px'
    rectEl.style.width = Math.max(0, visualR - visualL) + 'px'
    rectEl.style.height = Math.max(0, visualB - visualT) + 'px'

    applySelectedIds(useOutputStore.getState().viewMode === 'grid'
      ? getGridCardIdsInRect(l, t, r, b, dragGrid)
      : getListCardIdsInRect(l, t, r, b, dragGrid, gridRect))
  }

  document.addEventListener('pointerdown', event => {
    if (pointerId !== -1) return
    justBoxed = false
    if (event.button !== 0 || !event.isPrimary || event.pointerType === 'touch') return
    const target = event.target as Element
    if (!target.closest('#sectionOutputs')) return
    const grid = target.closest<HTMLElement>('.outputs-grid')
    if (!grid) return
    if (target.closest('.outputs-list-header, button, input, select, textarea, a, .outputs-empty, .outputs-toolbar, .outputs-batch-bar, .outputs-folder, [data-output-folder], [data-output-group]')) return
    const extend = event.ctrlKey || event.metaKey || event.shiftKey
    if (!extend && target.closest<HTMLElement>('[data-output-drag]')?.draggable) return

    pointerId = event.pointerId
    dragGrid = grid
    additiveSelection = extend
    selectionAtStart = extend ? useOutputStore.getState().selectedIds : new Set()
    pressClientX = event.clientX
    pressClientY = event.clientY
    const gridRect = grid.getBoundingClientRect()
    startContentX = event.clientX - gridRect.left + grid.scrollLeft
    startContentY = event.clientY - gridRect.top + grid.scrollTop
  })

  window.addEventListener('pointermove', event => {
    if (event.pointerId !== pointerId || !dragGrid) return
    if (!dragGrid.isConnected) { finish(); return }
    if (!rectEl) {
      if (Math.hypot(event.clientX - pressClientX, event.clientY - pressClientY) < 5) return
      const style = document.body.style
      previousSelectionStyle = style.userSelect
      previousWebkitSelectionStyle = style.webkitUserSelect
      style.userSelect = style.webkitUserSelect = 'none'
      document.getSelection()?.removeAllRanges()
      try { dragGrid.setPointerCapture(pointerId) } catch { /* window still receives pointer events */ }
      rectEl = document.createElement('div')
      rectEl.className = 'outputs-selection-rect'
      rectEl.style.cssText = 'position:fixed;z-index:99999;pointer-events:none'
      document.body.appendChild(rectEl)
    }
    event.preventDefault()
    currentClientX = event.clientX
    currentClientY = event.clientY

    updateDragSelection()
  }, { passive: false })

  document.querySelector('.outputs-grid')?.addEventListener('scroll', updateDragSelection, { passive: true })

  function finish(swallowClick = false) {
    const grid = dragGrid, id = pointerId
    dragGrid = null
    pointerId = -1
    selectionAtStart = new Set()
    if (!rectEl) return
    if (grid?.hasPointerCapture(id)) grid.releasePointerCapture(id)
    document.body.style.userSelect = previousSelectionStyle
    document.body.style.webkitUserSelect = previousWebkitSelectionStyle
    rectEl.remove()
    rectEl = null
    justBoxed = swallowClick
  }
  window.addEventListener('pointerup', event => {
    if (event.pointerId === pointerId) finish(true)
  })
  window.addEventListener('pointercancel', event => { if (event.pointerId === pointerId) finish() })
  window.addEventListener('lostpointercapture', event => { if (event.pointerId === pointerId) finish() })

  document.addEventListener('dragstart', event => {
    if (pointerId === -1) return
    event.preventDefault()
    event.stopPropagation()
  }, true)

  document.addEventListener('click', event => {
    if (!justBoxed || !event.detail) return
    justBoxed = false
    event.preventDefault()
    event.stopPropagation()
  }, true)

  window.addEventListener('blur', () => finish())
  document.addEventListener('visibilitychange', () => { if (document.hidden) finish() })
}
