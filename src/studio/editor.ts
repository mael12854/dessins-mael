// Cœur de l'éditeur : scène Konva, rendu du document, sélection, outils,
// zoom/déplacement, annuler/rétablir et export à la taille d'origine.
import Konva from 'konva';
import { drawBubble, hitBubble, tailVisible, textBox } from './bubble';
import {
  type ArrowItem, type BubbleItem, type Doc, type ImageItem, type Item, type LayerKey, type StrokeItem, type TextItem,
  FONTS, baseSize, cssFamily, displayText, fontStyle, layerOf, migrate, newArrow, newBubble, newLabel, newText, uid,
} from './model';

export type Tool = 'select' | 'text' | 'label' | 'bubble-oval' | 'bubble-rect' | 'bubble-thought' | 'arrow' | 'marker' | 'pen' | 'watercolor';
/** Outils qui tracent à main levée (gros feutre pour cacher, stylo pour dessiner). */
export const isDraw = (t: Tool) => t === 'marker' || t === 'pen' || t === 'watercolor';
export type View = 'clean' | 'original' | 'compare';

export interface EditorEvents {
  /** Le document a changé (committed = entrée d'historique créée). */
  change(doc: Doc, committed: boolean): void;
  select(item: Item | null): void;
  tool(tool: Tool): void;
  zoom(scale: number): void;
  history(canUndo: boolean, canRedo: boolean): void;
  editText(item: Item): void;
}

const HISTORY_MAX = 150;
const ACCENT = '#2F5DA8';
const HANDLE = '#C23B30';

export class Editor {
  readonly stage: Konva.Stage;
  private bg = new Konva.Layer();
  private images = new Konva.Layer();
  /** Aquarelle : calque mélangé au dessin en « produit » (multiply), à l'écran comme à l'export. */
  private paint = new Konva.Layer();
  private masks = new Konva.Layer();
  private bubbles = new Konva.Layer();
  private texts = new Konva.Layer();
  private ui = new Konva.Layer();
  private origImg = new Konva.Image({ image: undefined, listening: true, name: 'bg' });
  private cleanImg = new Konva.Image({ image: undefined, listening: true, name: 'bg' });
  private cleanGroup = new Konva.Group();
  private tr = new Konva.Transformer({
    borderStroke: ACCENT, borderStrokeWidth: 1.5, anchorStroke: ACCENT, anchorFill: '#FFFFFF',
    anchorSize: 14, anchorCornerRadius: 7, padding: 4, rotateAnchorOffset: 34,
    rotationSnaps: [0, 90, 180, 270], ignoreStroke: true, flipEnabled: false,
  });
  private tailHandle = this.handle();
  private arrowHandles = [this.handle(), this.handle(), this.handle(ACCENT)];
  private divider = new Konva.Line({ stroke: HANDLE, strokeWidth: 2, listening: false });
  private dividerHandle = this.handle(HANDLE);
  private brushCursor = new Konva.Circle({ stroke: ACCENT, strokeWidth: 1.5, dash: [4, 4], listening: false, visible: false });
  private drawing: { line: Konva.Line; points: number[] } | null = null;
  /** Réglages du gros feutre. */
  marker = { size: 0, color: 'auto' as string };
  pen = { size: 0, color: '#1A1816' as string };
  watercolor = { size: 0, color: '#5B9BD5' as string, opacity: 0.45 };
  /** Réglages de l'outil de tracé actif. */
  get brush(): { size: number; color: string; opacity?: number } { return this.tool === 'pen' ? this.pen : this.tool === 'watercolor' ? this.watercolor : this.marker; }
  /** Couleur du papier de l'original (pour le feutre « couleur du fond »). */
  private paper = '#FFFFFF';

  doc!: Doc;
  private nodes = new Map<string, Konva.Group | Konva.Text | Konva.Arrow>();
  /** Fichiers des images posées (clé → image décodée), fournis par le Studio avant load(). */
  assets = new Map<string, CanvasImageSource>();
  private selected: string | null = null;
  tool: Tool = 'select';
  view: View = 'clean';
  private split = 0.5;
  private history: string[] = [];
  private hIndex = -1;
  private panned = false;
  private pinch: { dist: number; center: { x: number; y: number } } | null = null;

  constructor(private container: HTMLDivElement, private ev: EditorEvents) {
    Konva.hitOnDragEnabled = true;
    Konva.dragDistance = 4;
    this.stage = new Konva.Stage({ container, width: container.clientWidth || 300, height: container.clientHeight || 300, draggable: true });
    this.cleanGroup.add(this.cleanImg);
    this.bg.add(this.origImg, this.cleanGroup);
    this.ui.add(this.divider, this.dividerHandle, this.tr, this.tailHandle, ...this.arrowHandles, this.brushCursor);
    this.stage.add(this.bg, this.images, this.paint, this.masks, this.bubbles, this.texts, this.ui);
    this.paint.getNativeCanvasElement().style.mixBlendMode = 'multiply';
    this.bindStage();
    this.bindHandles();
    new ResizeObserver(() => this.resize()).observe(container);
  }

  private handle(fill = HANDLE) {
    return new Konva.Circle({ radius: 9, fill, stroke: '#FFFFFF', strokeWidth: 2, draggable: true, visible: false, shadowColor: '#000', shadowOpacity: 0.25, shadowBlur: 4 });
  }

  // ————— Chargement —————
  load(doc: Doc, orig: CanvasImageSource, clean: CanvasImageSource, paper = '#FFFFFF') {
    this.doc = migrate(doc);
    this.paper = paper;
    if (!this.marker.size) this.marker.size = Math.round(baseSize(doc) * 1.4);
    if (!this.pen.size) this.pen.size = Math.max(3, Math.round(baseSize(doc) * 0.12));
    if (!this.watercolor.size) this.watercolor.size = Math.round(baseSize(doc) * 1.8);
    this.origImg.setAttrs({ image: orig, width: doc.width, height: doc.height });
    this.cleanImg.setAttrs({ image: clean, width: doc.width, height: doc.height });
    this.history = [JSON.stringify(doc)];
    this.hIndex = 0;
    this.selected = null;
    this.render();
    this.setView(doc.background === 'original' ? 'original' : 'clean');
    this.fit();
    this.emitHistory();
  }

  // ————— Rendu —————
  private layerNode(k: LayerKey) { return k === 'texts' ? this.texts : k === 'bubbles' ? this.bubbles : k === 'masks' ? this.masks : k === 'images' ? this.images : k === 'paint' ? this.paint : this.bg; }

  render() {
    const d = this.doc;
    this.bg.visible(d.layers.drawing.visible);
    for (const k of ['images', 'paint', 'masks', 'bubbles', 'texts'] as const) {
      this.layerNode(k).visible(d.layers[k].visible);
      this.layerNode(k).listening(!d.layers[k].locked);
    }
    const alive = new Set<string>();
    const order: Record<string, number> = { images: 0, paint: 0, masks: 0, bubbles: 0, texts: 0 };
    for (const it of d.items) {
      alive.add(it.id);
      let node = this.nodes.get(it.id);
      if (!node) { node = this.create(it); this.nodes.set(it.id, node); }
      const layer = this.layerNode(layerOf(it));
      if (node.getLayer() !== layer) node.moveTo(layer);
      this.update(node, it);
      node.zIndex(order[layerOf(it)]++);
    }
    for (const [id, node] of this.nodes) if (!alive.has(id)) { node.destroy(); this.nodes.delete(id); }
    const sel = this.getSelected();
    if (this.selected && (!sel || !this.doc.layers[layerOf(sel)].visible || this.doc.layers[layerOf(sel)].locked)) this.selected = null;
    this.refreshSelectionUI();
    this.stage.batchDraw();
  }

  private create(it: Item) {
    let node: Konva.Group | Konva.Text | Konva.Arrow;
    if (it.type === 'text') {
      node = new Konva.Text({ id: it.id, draggable: true, wrap: 'word', padding: 0 });
      node.on('transform', () => {
        const t = node as Konva.Text;
        const a = this.tr.getActiveAnchor();
        const sx = t.scaleX(), sy = t.scaleY();
        if (a === 'middle-left' || a === 'middle-right') t.width(Math.max(20, t.width() * sx));
        else { t.fontSize(Math.max(6, t.fontSize() * sy)); t.width(Math.max(20, t.width() * sx)); }
        t.scale({ x: 1, y: 1 });
      });
      node.on('transformend', () => {
        const t = node as Konva.Text;
        this.patchQuiet(it.id, { x: t.x(), y: t.y(), width: t.width(), size: Math.round(t.fontSize()), rotation: t.rotation() });
        this.commit();
      });
    } else if (it.type === 'bubble') {
      const g = new Konva.Group({ id: it.id, draggable: true });
      const body = new Konva.Shape({
        name: 'body', fill: '#FFFFFF',
        sceneFunc: (ctx, shape) => drawBubble(ctx._context, shape.getAttr('bubble')),
        hitFunc: (ctx, shape) => { hitBubble(ctx, shape.getAttr('bubble')); ctx.fillShape(shape); },
      });
      const label = new Konva.Text({ name: 'label', verticalAlign: 'middle', wrap: 'word', listening: false });
      g.add(body, label);
      // Le cadre de redimensionnement suit le corps de la bulle, pas la queue.
      const orig = g.getClientRect.bind(g);
      g.getClientRect = ((cfg?: any) => {
        const b = body.getAttr('bubble') as BubbleItem | undefined;
        if (cfg?.skipTransform && b) return { x: -b.w / 2, y: -b.h / 2, width: b.w, height: b.h };
        return orig(cfg);
      }) as typeof g.getClientRect;
      g.on('transform', () => {
        const b = this.find(it.id) as BubbleItem | undefined;
        if (!b) return;
        const sx = g.scaleX(), sy = g.scaleY();
        b.w = Math.max(20, b.w * sx); b.h = Math.max(20, b.h * sy);
        b.tailX *= sx; b.tailY *= sy;
        b.x = g.x(); b.y = g.y();
        g.scale({ x: 1, y: 1 });
        this.update(g, b);
        this.placeHandles();
      });
      g.on('transformend', () => this.commit());
      node = g;
    } else if (it.type === 'image') {
      node = new Konva.Image({ id: it.id, draggable: true, image: undefined }) as unknown as Konva.Text;
      node.on('transform', () => {
        const im = this.find(it.id) as ImageItem | undefined;
        if (!im) return;
        im.w = Math.max(10, im.w * node.scaleX()); im.h = Math.max(10, im.h * node.scaleY());
        node.scale({ x: 1, y: 1 });
        this.update(node, { ...im, x: node.x(), y: node.y(), rotation: node.rotation() });
      });
      node.on('transformend', () => {
        this.patchQuiet(it.id, { x: node.x(), y: node.y(), rotation: Math.round(node.rotation() * 10) / 10 } as Partial<ImageItem>);
        this.commit();
      });
    } else if (it.type === 'stroke') {
      node = new Konva.Line({ id: it.id, draggable: true, lineCap: 'round', lineJoin: 'round', tension: 0.35 }) as unknown as Konva.Arrow;
      node.on('dragend', () => {
        const s = this.find(it.id) as StrokeItem | undefined;
        if (!s) return;
        const dx = node.x(), dy = node.y();
        node.position({ x: 0, y: 0 });
        this.patchQuiet(s.id, { points: s.points.map((v, i) => v + (i % 2 ? dy : dx)) });
        this.commit();
      });
    } else {
      node = new Konva.Arrow({ id: it.id, draggable: true, points: [], tension: 0.5, lineCap: 'round', lineJoin: 'round', hitStrokeWidth: 24 });
      node.on('dragend', () => {
        const a = this.find(it.id) as ArrowItem | undefined;
        if (!a) return;
        const dx = node.x(), dy = node.y();
        node.position({ x: 0, y: 0 });
        this.patchQuiet(a.id, { x1: a.x1 + dx, y1: a.y1 + dy, x2: a.x2 + dx, y2: a.y2 + dy });
        this.commit();
      });
    }
    node.on('mousedown touchstart', (e) => {
      if (window.TouchEvent && e.evt instanceof TouchEvent && e.evt.touches.length > 1) return;
      if (isDraw(this.tool)) return; // on dessine par-dessus
      if (it.type === 'stroke' && this.tool !== 'select') return; // on écrit par-dessus le feutre
      if (this.tool !== 'select') this.setTool('select');
      this.select(it.id);
    });
    node.on('dragmove', () => {
      if (it.type === 'bubble') { const b = this.find(it.id) as BubbleItem; if (b) { b.x = node.x(); b.y = node.y(); } }
      this.placeHandles();
    });
    if (it.type !== 'arrow' && it.type !== 'stroke') {
      node.on('dragend', () => { this.patchQuiet(it.id, { x: node.x(), y: node.y() }); this.commit(); });
      if (it.type !== 'image') node.on('dblclick dbltap', () => { const cur = this.find(it.id); if (cur) this.ev.editText(cur); });
    }
    return node;
  }

  private update(node: Konva.Node, it: Item) {
    if (it.type === 'text') {
      (node as Konva.Text).setAttrs({
        x: it.x, y: it.y, width: it.width, rotation: it.rotation, text: displayText(it),
        fontFamily: cssFamily(it.font), fontSize: it.size, fontStyle: fontStyle(it),
        align: it.align, fill: it.color, lineHeight: it.lineHeight,
      });
    } else if (it.type === 'bubble') {
      const g = node as Konva.Group;
      g.setAttrs({ x: it.x, y: it.y, rotation: 0 });
      const body = g.findOne('.body') as Konva.Shape;
      body.setAttr('bubble', { ...it });
      body.fill(it.fill);
      const box = textBox(it);
      (g.findOne('.label') as Konva.Text).setAttrs({
        ...box, text: displayText(it), fontFamily: cssFamily(it.font), fontSize: it.size,
        fontStyle: fontStyle(it), align: it.align, fill: it.color, lineHeight: it.lineHeight,
      });
    } else if (it.type === 'image') {
      const img = this.assets.get(it.asset);
      (node as unknown as Konva.Image).setAttrs({
        image: img, x: it.x, y: it.y, width: it.w, height: it.h, offsetX: it.w / 2, offsetY: it.h / 2, rotation: it.rotation,
        // Fichier introuvable sur cet appareil : un emplacement gris plutôt qu'un vide.
        fill: img ? undefined : '#D9D3C7',
      });
    } else if (it.type === 'stroke') {
      (node as unknown as Konva.Line).setAttrs({
        x: 0, y: 0, points: it.points, strokeWidth: it.size, stroke: this.strokeColor(it.color),
        hitStrokeWidth: Math.max(it.size, 20), draggable: !isDraw(this.tool),
        ...this.strokeLook(it.brush, it.color, it.size, it.opacity),
      });
    } else {
      const len = Math.hypot(it.x2 - it.x1, it.y2 - it.y1) || 1;
      const mx = (it.x1 + it.x2) / 2, my = (it.y1 + it.y2) / 2;
      const px = -(it.y2 - it.y1) / len, py = (it.x2 - it.x1) / len;
      const off = it.bend * len * 0.25;
      (node as Konva.Arrow).setAttrs({
        x: 0, y: 0, points: [it.x1, it.y1, mx + px * off, my + py * off, it.x2, it.y2],
        stroke: it.color, fill: it.color, strokeWidth: it.width,
        pointerLength: it.width * 4.5, pointerWidth: it.width * 4,
      });
    }
  }

  /** Après chargement des polices : recalculer la mise en page des textes. */
  refreshFonts() {
    for (const node of this.nodes.values()) {
      const texts = node instanceof Konva.Text ? [node] : node instanceof Konva.Group ? (node.find('Text') as Konva.Text[]) : [];
      for (const t of texts) { const f = t.fontFamily(); t.fontFamily(''); t.fontFamily(f); }
    }
    this.stage.batchDraw();
    this.refreshSelectionUI();
  }

  // ————— Sélection —————
  find(id: string) { return this.doc.items.find((x) => x.id === id); }
  getSelected() { return this.selected ? this.find(this.selected) ?? null : null; }

  select(id: string | null) {
    if (id === this.selected) { this.refreshSelectionUI(); return; }
    this.selected = id;
    this.refreshSelectionUI();
    this.ev.select(this.getSelected());
  }

  private refreshSelectionUI() {
    const it = this.getSelected();
    const node = it ? this.nodes.get(it.id) : undefined;
    if (it && node && it.type !== 'arrow' && it.type !== 'stroke') {
      const isText = it.type === 'text', isImage = it.type === 'image';
      this.tr.setAttrs({
        rotateEnabled: isText || isImage,
        keepRatio: isText || isImage,
        enabledAnchors: isImage
          ? ['top-left', 'top-right', 'bottom-left', 'bottom-right']
          : isText
          ? ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'middle-left', 'middle-right']
          : ['top-left', 'top-center', 'top-right', 'middle-left', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'],
      });
      this.tr.nodes([node]);
    } else this.tr.nodes([]);
    this.placeHandles();
    this.ui.batchDraw();
  }

  private placeHandles() {
    const it = this.getSelected();
    const s = 1 / this.stage.scaleX();
    const all = [this.tailHandle, ...this.arrowHandles, this.dividerHandle];
    for (const h of all) h.scale({ x: s, y: s });
    this.tailHandle.visible(false);
    this.arrowHandles.forEach((h) => h.visible(false));
    if (it?.type === 'bubble' && it.tail) {
      this.tailHandle.setAttrs({ x: it.x + it.tailX, y: it.y + it.tailY, visible: true });
    } else if (it?.type === 'arrow') {
      const n = this.nodes.get(it.id) as Konva.Arrow | undefined;
      const p = n?.points() ?? [];
      const ox = n?.x() ?? 0, oy = n?.y() ?? 0;
      if (p.length === 6) {
        this.arrowHandles[0].setAttrs({ x: p[0] + ox, y: p[1] + oy, visible: true });
        this.arrowHandles[1].setAttrs({ x: p[4] + ox, y: p[5] + oy, visible: true });
        this.arrowHandles[2].setAttrs({ x: p[2] + ox, y: p[3] + oy, visible: true });
      }
    }
    if (this.view === 'compare') {
      const x = this.split * this.doc.width;
      this.divider.setAttrs({ points: [x, 0, x, this.doc.height], strokeWidth: 2 * s, visible: true });
      this.dividerHandle.setAttrs({ x, y: this.visibleCenterY(), visible: true });
    } else { this.divider.visible(false); this.dividerHandle.visible(false); }
    this.ui.batchDraw();
  }

  private visibleCenterY() {
    const s = this.stage.scaleX();
    const y = (this.stage.height() / 2 - this.stage.y()) / s;
    return Math.min(Math.max(y, 0), this.doc?.height ?? 0);
  }

  private bindHandles() {
    this.tailHandle.on('dragmove', () => {
      const b = this.getSelected();
      if (b?.type !== 'bubble') return;
      b.tailX = this.tailHandle.x() - b.x; b.tailY = this.tailHandle.y() - b.y;
      const n = this.nodes.get(b.id); if (n) this.update(n, b);
      this.bubbles.batchDraw();
    });
    this.tailHandle.on('dragend', () => this.commit());
    this.arrowHandles.forEach((h, i) => {
      h.on('dragmove', () => {
        const a = this.getSelected();
        if (a?.type !== 'arrow') return;
        if (i === 0) { a.x1 = h.x(); a.y1 = h.y(); }
        else if (i === 1) { a.x2 = h.x(); a.y2 = h.y(); }
        else {
          const len = Math.hypot(a.x2 - a.x1, a.y2 - a.y1) || 1;
          const mx = (a.x1 + a.x2) / 2, my = (a.y1 + a.y2) / 2;
          const px = -(a.y2 - a.y1) / len, py = (a.x2 - a.x1) / len;
          a.bend = Math.max(-1.5, Math.min(1.5, ((h.x() - mx) * px + (h.y() - my) * py) / (len * 0.25)));
        }
        const n = this.nodes.get(a.id); if (n) this.update(n, a);
        if (i !== 2) this.placeHandles();
        this.bubbles.batchDraw();
      });
      h.on('dragend', () => { this.placeHandles(); this.commit(); });
    });
    this.dividerHandle.on('dragmove', () => {
      this.split = Math.min(1, Math.max(0, this.dividerHandle.x() / this.doc.width));
      this.dividerHandle.y(this.visibleCenterY());
      this.applyView();
    });
  }

  // ————— Outils et interactions —————
  setTool(t: Tool) {
    const wasDraw = isDraw(this.tool);
    this.tool = t;
    this.container.style.cursor = t === 'select' ? 'default' : isDraw(t) ? 'none' : 'crosshair';
    this.stage.draggable(!isDraw(t));
    if (!isDraw(t)) { this.brushCursor.visible(false); this.ui.batchDraw(); }
    if (t !== 'select') this.select(null);
    if (wasDraw !== isDraw(t)) this.render(); // traits déplaçables ou non
    this.ev.tool(t);
  }

  /** Règle l'outil de tracé actif (feutre ou stylo). */
  setBrush(p: Partial<{ size: number; color: string; opacity: number }>) {
    Object.assign(this.brush, p);
    this.brushCursor.radius(this.brush.size / 2);
    this.ui.batchDraw();
  }

  setMarker(p: Partial<{ size: number; color: string }>) {
    Object.assign(this.marker, p);
    this.brushCursor.radius(this.marker.size / 2);
    this.ui.batchDraw();
  }

  /** Couleur réelle d'un trait : « auto » = papier du fond affiché. */
  private strokeColor(c: string) {
    if (c !== 'auto') return c;
    const bg = this.view === 'compare' ? this.doc.background : this.view;
    return bg === 'original' ? this.paper : '#FFFFFF';
  }

  /** Rendu d'un trait : net (stylo, feutre) ou lavis d'aquarelle (transparent, bords fondus, couches qui se superposent). */
  private strokeLook(brush: 'watercolor' | undefined, color: string, size: number, opacity = 0.45) {
    if (brush !== 'watercolor') return { opacity: 1, globalCompositeOperation: 'source-over' as const, shadowEnabled: false, tension: 0.35 };
    return {
      opacity, globalCompositeOperation: 'multiply' as const, tension: 0.45,
      shadowEnabled: true, shadowColor: color, shadowBlur: size * 0.45, shadowOpacity: 0.9, shadowForStrokeEnabled: true,
    };
  }
  private drawLayer() { return this.tool === 'watercolor' ? this.paint : this.masks; }

  private refreshStrokes() {
    for (const it of this.doc.items) {
      if (it.type !== 'stroke') continue;
      const n = this.nodes.get(it.id) as unknown as Konva.Line | undefined;
      n?.stroke(this.strokeColor(it.color));
    }
    this.masks.batchDraw();
  }

  // ————— Gros feutre —————
  private startStroke(e: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    if (window.TouchEvent && e.evt instanceof TouchEvent && e.evt.touches.length > 1) return;
    const p = this.masks.getRelativePointerPosition();
    if (!p) return;
    const wc = this.tool === 'watercolor';
    const line = new Konva.Line({
      points: [p.x, p.y, p.x + 0.01, p.y], stroke: this.strokeColor(this.brush.color), strokeWidth: this.brush.size,
      lineCap: 'round', lineJoin: 'round', listening: false,
      ...this.strokeLook(wc ? 'watercolor' : undefined, this.brush.color, this.brush.size, this.brush.opacity),
    });
    const layer = this.drawLayer();
    layer.add(line);
    this.drawing = { line, points: [p.x, p.y] };
    layer.batchDraw();
  }

  private moveStroke() {
    const p = this.masks.getRelativePointerPosition();
    if (!p) return;
    if (isDraw(this.tool) && !this.pinch) {
      this.brushCursor.setAttrs({ x: p.x, y: p.y, radius: Math.max(this.brush.size / 2, 3 / this.stage.scaleX()), strokeWidth: 1.5 / this.stage.scaleX(), visible: true });
      this.ui.batchDraw();
    }
    const d = this.drawing;
    if (!d) return;
    const n = d.points.length;
    if (Math.hypot(p.x - d.points[n - 2], p.y - d.points[n - 1]) < Math.max(1, this.brush.size * 0.08)) return;
    d.points.push(p.x, p.y);
    d.line.points(d.points);
    d.line.getLayer()?.batchDraw();
  }

  private endStroke() {
    const d = this.drawing;
    if (!d) return;
    this.drawing = null;
    d.line.destroy();
    const pts = d.points.length >= 4 ? d.points : [d.points[0], d.points[1], d.points[0] + 0.01, d.points[1]];
    const it: StrokeItem = { id: uid(), type: 'stroke', points: pts.map((v) => Math.round(v * 10) / 10), size: this.brush.size, color: this.brush.color };
    if (this.tool === 'watercolor') { it.brush = 'watercolor'; it.opacity = this.watercolor.opacity; }
    this.add(it);
  }

  private cancelStroke() {
    if (!this.drawing) return;
    const layer = this.drawing.line.getLayer();
    this.drawing.line.destroy();
    this.drawing = null;
    layer?.batchDraw();
  }

  private bindStage() {
    const st = this.stage;
    st.on('dragstart', (e) => { if (e.target === st) this.panned = true; });
    st.on('dragmove', (e) => { if (e.target === st) this.placeHandles(); });
    st.on('click tap', (e) => {
      if (this.panned) { this.panned = false; return; }
      if (isDraw(this.tool)) return;
      const t = e.target;
      const onBackground = t === st || t.hasName('bg') || (t.getLayer() === this.masks && this.tool !== 'select');
      if (!onBackground) return;
      if (this.tool === 'select') { this.select(null); return; }
      const p = this.texts.getRelativePointerPosition();
      if (!p) return;
      this.createAt(this.tool, p.x, p.y);
    });
    st.on('mousedown touchstart', (e) => { this.panned = false; if (isDraw(this.tool)) this.startStroke(e); });
    st.on('mousemove touchmove', () => this.moveStroke());
    st.on('mouseup touchend', () => this.endStroke());
    st.on('mouseleave', () => { this.brushCursor.visible(false); this.ui.batchDraw(); });
    window.addEventListener('mouseup', () => this.endStroke());

    st.on('wheel', (e) => {
      e.evt.preventDefault();
      const ev = e.evt as WheelEvent;
      if (ev.ctrlKey || ev.metaKey) {
        const p = st.getPointerPosition() ?? { x: st.width() / 2, y: st.height() / 2 };
        this.zoomAt(st.scaleX() * Math.pow(1.002, -Math.max(-200, Math.min(200, ev.deltaY))), p);
      } else {
        st.position({ x: st.x() - ev.deltaX, y: st.y() - ev.deltaY });
        this.placeHandles();
        st.batchDraw();
      }
    });

    // Pincer pour zoomer (deux doigts).
    st.on('touchmove', (e) => {
      const touches = (e.evt as TouchEvent).touches;
      if (touches.length !== 2) return;
      e.evt.preventDefault();
      this.cancelStroke();
      this.brushCursor.visible(false);
      if (st.isDragging()) st.stopDrag();
      for (const n of this.nodes.values()) if (n.isDragging()) n.stopDrag();
      const r = this.container.getBoundingClientRect();
      const p1 = { x: touches[0].clientX - r.left, y: touches[0].clientY - r.top };
      const p2 = { x: touches[1].clientX - r.left, y: touches[1].clientY - r.top };
      const center = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y);
      if (!this.pinch) { this.pinch = { dist, center }; return; }
      const s0 = st.scaleX();
      const pointTo = { x: (this.pinch.center.x - st.x()) / s0, y: (this.pinch.center.y - st.y()) / s0 };
      const s1 = this.clampScale(s0 * (dist / this.pinch.dist));
      st.scale({ x: s1, y: s1 });
      st.position({ x: center.x - pointTo.x * s1, y: center.y - pointTo.y * s1 });
      this.pinch = { dist, center };
      this.panned = true;
      this.afterZoom();
    });
    st.on('touchend touchcancel', () => { this.pinch = null; });
  }

  createAt(tool: Tool, x: number, y: number) {
    let it: Item;
    if (tool === 'text') it = newText(this.doc, x, y);
    else if (tool === 'label') it = newLabel(this.doc, x, y);
    else if (tool === 'arrow') it = newArrow(this.doc, x, y);
    else it = newBubble(this.doc, x, y, tool === 'bubble-rect' ? 'rect' : tool === 'bubble-thought' ? 'thought' : 'oval');
    if (it.type === 'text') { it.x -= it.width / 2; it.y -= it.size / 2; }
    this.add(it);
    this.setTool('select');
    this.select(it.id);
    if (it.type !== 'arrow') this.ev.editText(it);
  }

  /** Pose une image (déjà décodée dans `assets`) sur le dessin, centrée sur (x, y) ou au milieu de la vue. */
  addImage(asset: string, name: string, width: number, height: number, at?: { x: number; y: number }) {
    const d = this.doc;
    const k = Math.min(1, (d.width * 0.45) / width, (d.height * 0.45) / height);
    const s = this.stage.scaleX();
    const cx = at?.x ?? (this.stage.width() / 2 - this.stage.x()) / s;
    const cy = at?.y ?? (this.stage.height() / 2 - this.stage.y()) / s;
    const it: ImageItem = {
      id: uid(), type: 'image', asset, name, w: Math.round(width * k), h: Math.round(height * k), rotation: 0,
      x: Math.round(Math.min(d.width, Math.max(0, cx))), y: Math.round(Math.min(d.height, Math.max(0, cy))),
    };
    this.setTool('select');
    this.add(it);
    this.select(it.id);
    return it;
  }

  /** Point du dessin sous un point de l'écran (pour un fichier lâché sur la planche). */
  docPoint(clientX: number, clientY: number) {
    const r = this.container.getBoundingClientRect();
    const s = this.stage.scaleX();
    return { x: (clientX - r.left - this.stage.x()) / s, y: (clientY - r.top - this.stage.y()) / s };
  }

  // ————— Modifications —————
  private patchQuiet(id: string, p: Partial<Item>) {
    const it = this.find(id);
    if (it) Object.assign(it, p);
  }

  patch(id: string, p: Partial<Item>, commit = true) {
    this.patchQuiet(id, p);
    this.render();
    if (commit) this.commit(); else this.ev.change(this.doc, false);
  }

  add(it: Item) {
    const layer = layerOf(it);
    if (this.doc.layers[layer].locked) this.doc.layers[layer].locked = false;
    if (!this.doc.layers[layer].visible) this.doc.layers[layer].visible = true;
    this.doc.items.push(it);
    this.render();
    this.commit();
  }

  remove(id = this.selected) {
    if (!id) return;
    this.doc.items = this.doc.items.filter((x) => x.id !== id);
    if (this.selected === id) this.select(null);
    this.render();
    this.commit();
  }

  duplicate(id = this.selected) {
    const it = id ? this.find(id) : null;
    if (!it) return;
    const off = Math.round(Math.max(this.doc.width, this.doc.height) * 0.02);
    const copy = { ...structuredClone(it), id: uid() } as Item;
    if (copy.type === 'arrow') { copy.x1 += off; copy.x2 += off; copy.y1 += off; copy.y2 += off; }
    else if (copy.type === 'stroke') copy.points = copy.points.map((v) => v + off);
    else { copy.x += off; copy.y += off; }
    this.doc.items.push(copy);
    this.render();
    this.select(copy.id);
    this.commit();
  }

  /** Change l'ordre d'empilement dans le calque de l'élément. */
  reorder(id: string, dir: 'front' | 'back' | 'up' | 'down') {
    const it = this.find(id);
    if (!it) return;
    const L = layerOf(it);
    const same = this.doc.items.filter((x) => layerOf(x) === L);
    const others = this.doc.items.filter((x) => layerOf(x) !== L);
    const i = same.indexOf(it);
    same.splice(i, 1);
    const j = dir === 'front' ? same.length : dir === 'back' ? 0 : dir === 'up' ? Math.min(same.length, i + 1) : Math.max(0, i - 1);
    same.splice(j, 0, it);
    this.doc.items = [...others, ...same];
    this.render();
    this.commit();
  }

  nudge(dx: number, dy: number) {
    const it = this.getSelected();
    if (!it) return;
    if (it.type === 'arrow') { it.x1 += dx; it.x2 += dx; it.y1 += dy; it.y2 += dy; }
    else if (it.type === 'stroke') it.points = it.points.map((v, i) => v + (i % 2 ? dy : dx));
    else { it.x += dx; it.y += dy; }
    this.render();
    this.commitSoon();
  }

  setLayer(k: LayerKey, p: Partial<{ visible: boolean; locked: boolean }>) {
    Object.assign(this.doc.layers[k], p);
    this.render();
    this.commit();
  }

  /** Appelé quand on change le fond (le Studio l'applique aux autres pages du dessin). */
  onBackground?: (bg: 'clean' | 'original') => void;
  setBackground(bg: 'clean' | 'original') {
    this.doc.background = bg;
    this.commit();
    this.onBackground?.(bg);
    if (this.view !== 'compare') this.setView(bg);
    else this.refreshStrokes();
  }

  /** Agrandit la bulle pour que le texte tienne dedans. */
  fitBubble(id: string) {
    const b = this.find(id);
    if (b?.type !== 'bubble') return;
    const box = textBox(b);
    const t = new Konva.Text({
      text: displayText(b), width: box.width, fontFamily: cssFamily(b.font), fontSize: b.size,
      fontStyle: fontStyle(b), lineHeight: b.lineHeight, wrap: 'word',
    });
    const k = box.height / b.h;
    const need = t.height() / k + b.size * 0.6;
    t.destroy();
    const ratio = need / b.h;
    b.tailY *= ratio;
    b.h = Math.max(b.size * 2, need);
    this.render();
    this.commit();
  }

  // ————— Historique —————
  private commitTimer = 0;
  commitSoon() { clearTimeout(this.commitTimer); this.commitTimer = window.setTimeout(() => this.commit(), 500); }

  commit() {
    clearTimeout(this.commitTimer);
    this.commitTimer = 0;
    const snap = JSON.stringify(this.doc);
    if (snap === this.history[this.hIndex]) { this.ev.change(this.doc, false); return; }
    this.history = this.history.slice(0, this.hIndex + 1);
    this.history.push(snap);
    if (this.history.length > HISTORY_MAX) this.history.shift();
    this.hIndex = this.history.length - 1;
    this.ev.change(this.doc, true);
    this.emitHistory();
  }

  private restore(i: number) {
    this.hIndex = i;
    this.doc = migrate(JSON.parse(this.history[i]));
    this.render();
    this.ev.select(this.getSelected());
    this.ev.change(this.doc, true);
    this.emitHistory();
    if (this.view !== 'compare') this.setView(this.doc.background);
  }
  undo() { this.flushPending(); if (this.hIndex > 0) this.restore(this.hIndex - 1); }
  redo() { if (this.hIndex < this.history.length - 1) this.restore(this.hIndex + 1); }
  private flushPending() { if (this.commitTimer) this.commit(); }
  private emitHistory() { this.ev.history(this.hIndex > 0, this.hIndex < this.history.length - 1); }

  // ————— Vue : fond, comparaison, zoom —————
  setView(v: View) {
    this.view = v;
    this.applyView();
    this.placeHandles();
  }

  private applyView() {
    const W = this.doc.width;
    this.origImg.visible(this.view !== 'clean');
    this.cleanGroup.visible(this.view !== 'original');
    if (this.view === 'compare') {
      const x = this.split * W;
      this.cleanGroup.clipFunc((ctx) => { ctx.rect(x, 0, W - x, this.doc.height); });
    } else this.cleanGroup.clipFunc(undefined as any);
    this.divider.points([this.split * W, 0, this.split * W, this.doc.height]);
    this.refreshStrokes();
    this.bg.batchDraw();
    this.ui.batchDraw();
  }

  private clampScale(s: number) { return Math.min(8, Math.max(0.02, s)); }
  private afterZoom() { this.placeHandles(); this.stage.batchDraw(); this.ev.zoom(this.stage.scaleX()); }

  zoomAt(scale: number, p: { x: number; y: number }) {
    const st = this.stage, s0 = st.scaleX(), s1 = this.clampScale(scale);
    const pointTo = { x: (p.x - st.x()) / s0, y: (p.y - st.y()) / s0 };
    st.scale({ x: s1, y: s1 });
    st.position({ x: p.x - pointTo.x * s1, y: p.y - pointTo.y * s1 });
    this.afterZoom();
  }
  zoomBy(f: number) { this.zoomAt(this.stage.scaleX() * f, { x: this.stage.width() / 2, y: this.stage.height() / 2 }); }

  fit() {
    const st = this.stage, pad = Math.min(32, st.width() * 0.04);
    const s = this.clampScale(Math.min((st.width() - pad * 2) / this.doc.width, (st.height() - pad * 2) / this.doc.height));
    st.scale({ x: s, y: s });
    st.position({ x: (st.width() - this.doc.width * s) / 2, y: (st.height() - this.doc.height * s) / 2 });
    this.afterZoom();
  }
  actualSize() { this.zoomAt(1, { x: this.stage.width() / 2, y: this.stage.height() / 2 }); }

  private resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    const first = this.stage.width() < 10;
    const dw = w - this.stage.width(), dh = h - this.stage.height();
    this.stage.size({ width: w, height: h });
    if (this.doc && first) { this.fit(); return; }
    // Garder le même point au centre de l'écran (ouverture du tiroir sur téléphone).
    this.stage.position({ x: this.stage.x() + dw / 2, y: this.stage.y() + dh / 2 });
    this.placeHandles();
    this.stage.batchDraw();
  }

  // ————— Export —————
  /** Image finale à la taille exacte du dessin d'origine. */
  renderFinal(maxSide?: number): HTMLCanvasElement {
    const st = this.stage;
    const saved = { scale: st.scaleX(), pos: st.position(), view: this.view };
    const sel = this.selected;
    this.selected = null;
    this.tr.nodes([]);
    this.ui.visible(false);
    this.view = this.doc.background;
    this.applyView();
    const ratio = maxSide ? Math.min(1, maxSide / Math.max(this.doc.width, this.doc.height)) : 1;
    st.scale({ x: 1, y: 1 });
    st.position({ x: 0, y: 0 });
    let canvas: HTMLCanvasElement;
    try {
      // Calque par calque, comme Konva, mais l'aquarelle est posée en « produit » sur ce qui est dessous (comme à l'écran).
      canvas = document.createElement('canvas');
      canvas.width = Math.round(this.doc.width * ratio); canvas.height = Math.round(this.doc.height * ratio);
      const ctx = canvas.getContext('2d')!;
      for (const layer of st.getLayers()) {
        if (!layer.isVisible()) continue;
        const c = layer.toCanvas({ x: 0, y: 0, width: this.doc.width, height: this.doc.height, pixelRatio: ratio, imageSmoothingEnabled: true });
        ctx.globalCompositeOperation = layer === this.paint ? 'multiply' : 'source-over';
        ctx.drawImage(c, 0, 0, canvas.width, canvas.height);
      }
      ctx.globalCompositeOperation = 'source-over';
    } finally {
      st.scale({ x: saved.scale, y: saved.scale });
      st.position(saved.pos);
      this.ui.visible(true);
      this.view = saved.view;
      this.applyView();
      this.selected = sel;
      this.refreshSelectionUI();
      st.batchDraw();
    }
    return canvas;
  }
}
