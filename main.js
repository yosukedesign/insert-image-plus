'use strict';

/**
 * Insert Image Plus
 *
 * 1. 挿入ピッカー（コマンド「画像を挿入する」）
 *    接頭辞（icon / logo …）を自動集計してカテゴリ選択 → サムネ一覧 → クリックで ![[…]] 挿入。
 * 2. 管理画面（コマンド「画像を管理する」／リボン）
 *    フォルダ × 接頭辞で絞る一覧＋詳細パネル。1枚ずつ：開く／リンクをコピー／リネーム／移動／WebP変換／削除。
 *    一括操作は持たない（検出できない参照がある以上、まとめて消す操作は事故の温床）。
 *
 * 参照数は Obsidian の metadataCache.resolvedLinks の逆引き。Markdown内の [[ ]] / ![[ ]] / []() だけが対象なので、
 * UIでは「未参照」と言わず「検出できた参照 N」と表示する（Canvas / frontmatterの素の文字列 / コードブロック内は対象外）。
 */

const {
  Plugin, PluginSettingTab, Setting, FuzzySuggestModal, Modal, Notice,
  MarkdownView, ItemView, TFile, TFolder, normalizePath, setIcon,
} = require('obsidian');

// <img> でそのまま描画できる画像拡張子
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp'];
// WebP に変換してよいラスタ形式（gif はアニメが失われる・svg はベクター・webp は済み → 対象外）
const WEBP_SOURCE_EXTS = ['png', 'jpg', 'jpeg', 'bmp', 'avif'];
const PREFIX_SEP = ' - '; // 「接頭辞 - 内容.png」の区切り
const MANAGER_VIEW_TYPE = 'yosuke-insert-image-manager';

const DEFAULT_SETTINGS = {
  folders: [],                  // 空＝Vault全体（フォルダで縛らないのが既定）
  includeImages: true,          // png/jpg/svg…
  includeExcalidraw: true,      // .excalidraw / .excalidraw.md
  includeMd: false,             // 素の .md ノート（本文を埋め込み）
  insertFormat: 'transclusion', // 'transclusion' = ![[..]] / 'wikilink' = [[..]]
  defaultWidth: '',             // 例 "200" → ![[name|200]]（空なら幅なし）
  recentLimit: 40,
  recent: [],                   // 最近挿入したファイルパス（新しい順）
  batchSize: 80,                // グリッドの遅延ロード1回分
  excalidrawThumbnails: false,  // Excalidrawをサムネ生成（重いので既定OFF）
  // ── 管理画面 ──
  prefixMode: 'auto',           // 管理画面：'auto' = ファイル名から自動集計 / 'whitelist' = 指定の接頭辞のみ / 'off' = カテゴリ無し
  prefixWhitelist: [],          // 管理画面：prefixMode === 'whitelist' のときに出す接頭辞
  insertPrefixMode: 'auto',     // 挿入ピッカー：同上（管理画面とは別に持つ）
  insertPrefixWhitelist: [],    // 挿入ピッカー：同上
  showRefBadge: true,           // グリッドのカードに参照数バッジを出す
  webpQuality: 0.8,             // WebP変換の品質 0.1〜1.0
};

// ファイルの種別を判定
function fileKind(file) {
  const ext = file.extension.toLowerCase();
  if (ext === 'excalidraw' || file.name.toLowerCase().endsWith('.excalidraw.md')) return 'excalidraw';
  if (IMAGE_EXTS.includes(ext)) return 'image';
  if (ext === 'md') return 'md';
  return null;
}

// 「接頭辞 - 内容」を分解（接頭辞が無ければ prefix: null）
function splitPrefix(basename) {
  const idx = basename.indexOf(PREFIX_SEP);
  if (idx > 0) return { prefix: basename.slice(0, idx).trim(), body: basename.slice(idx + PREFIX_SEP.length) };
  return { prefix: null, body: basename };
}

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatDate(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

module.exports = class YosukeInsertImagePlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.svgCache = new Map(); // Excalidrawサムネ(SVGElement)のキャッシュ
    this.webpSupported = null; // null=未判定 / true / false
    this.detectWebpSupport();

    // mdエディタ／Excalidrawキャンバスの両方で有効。挿入先が無い場所ではパレットに出ない
    this.addCommand({
      id: 'insert-image',
      name: '画像を挿入する',
      checkCallback: (checking) => {
        const target = this.getInsertTarget();
        if (checking) return !!target;
        if (target) this.startInsert(target);
        return true;
      },
    });

    // 管理画面（どこからでも開ける）
    this.registerView(MANAGER_VIEW_TYPE, (leaf) => new ImageManagerView(leaf, this));
    this.addCommand({
      id: 'open-image-manager',
      name: '画像を管理する',
      callback: () => this.openManager(),
    });
    this.addRibbonIcon('gallery-thumbnails', 'Insert Image Plus: 画像を管理する', () => this.openManager());
    // 挿入もリボンから（開いているエディタ／Excalidrawに入れる。無ければ案内）
    this.addRibbonIcon('image-plus', 'Insert Image Plus: 画像を挿入する', () => {
      const target = this.getInsertTarget();
      if (target) this.startInsert(target);
      else new Notice('挿入先がありません。ノート（編集モード）か Excalidraw を開いてから押してください。');
    });

    this.addSettingTab(new YosukeInsertImageSettingTab(this.app, this));
  }

  async openManager() {
    const existing = this.app.workspace.getLeavesOfType(MANAGER_VIEW_TYPE);
    let leaf;
    if (existing.length > 0) {
      leaf = existing[0];
    } else {
      leaf = this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: MANAGER_VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  // WebP書き出しが「この描画エンジンで」できるかを1回だけ試す（OSでなくエンジンで決まる：Chromium=可 / WebKit=不可）
  async detectWebpSupport() {
    try {
      const c = document.createElement('canvas');
      c.width = 1; c.height = 1;
      const blob = await new Promise((resolve) => c.toBlob(resolve, 'image/webp', 0.8));
      this.webpSupported = !!blob && blob.type === 'image/webp';
    } catch (e) {
      this.webpSupported = false;
    }
  }

  // Excalidraw の図か（.excalidraw / .excalidraw.md の名前、または frontmatter の excalidraw-plugin キー）
  isExcalidrawFile(file) {
    if (!(file instanceof TFile)) return false;
    if (fileKind(file) === 'excalidraw') return true;
    if (file.extension !== 'md') return false;
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return !!(fm && fm['excalidraw-plugin']);
  }

  // Excalidrawプラグインの自動化API（無ければ null）
  getEA() {
    const p = this.app.plugins.plugins['obsidian-excalidraw-plugin'];
    return p ? p.ea : null;
  }

  // いま挿入すべき先を判定：Excalidrawキャンバス優先、次にmdエディタ
  getInsertTarget() {
    const active = this.app.workspace.getActiveViewOfType(ItemView);
    const vt = active && active.getViewType && active.getViewType();
    if (vt === 'excalidraw' && this.getEA()) {
      return { mode: 'excalidraw', view: active };
    }
    const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (mdView && mdView.editor) {
      return { mode: 'editor', editor: mdView.editor };
    }
    return null;
  }

  // 対象ファイル一覧（Vault全体 or 任意フォルダ＋種別トグルで絞る）
  getSourceFiles() {
    const folders = (this.settings.folders || []).map((f) => f.replace(/\/+$/, '')).filter((f) => f !== '');
    const s = this.settings;
    return this.app.vault.getFiles().filter((f) => {
      const kind = fileKind(f);
      if (!kind) return false;
      if (kind === 'image' && !s.includeImages) return false;
      if (kind === 'excalidraw' && !s.includeExcalidraw) return false;
      if (kind === 'md' && !s.includeMd) return false;
      if (folders.length === 0) return true; // Vault全体
      return folders.some((dir) => f.path === dir || f.path.startsWith(dir + '/'));
    });
  }

  // 接頭辞（' - ' の前）を集計 → [[prefix, count], …] 多い順
  detectPrefixes(files) {
    const counts = new Map();
    for (const f of files) {
      const { prefix } = splitPrefix(f.basename);
      if (prefix) counts.set(prefix, (counts.get(prefix) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }

  // 設定「接頭辞の出し方」を通した接頭辞一覧（挿入ピッカー・管理画面で共用）
  visiblePrefixes(files, scope = 'manager') {
    const s = this.settings;
    const mode = (scope === 'insert' ? s.insertPrefixMode : s.prefixMode) || 'auto';
    const list = scope === 'insert' ? s.insertPrefixWhitelist : s.prefixWhitelist;
    if (mode === 'off') return [];
    const detected = this.detectPrefixes(files);
    if (mode === 'whitelist') {
      const allow = new Set((list || []).map((p) => p.trim()).filter(Boolean));
      return detected.filter(([p]) => allow.has(p));
    }
    return detected;
  }

  // ── 参照（被リンク）：metadataCache.resolvedLinks の逆引き ─────────────
  // 戻り値：Map<targetPath, Set<sourcePath>>
  buildReverseLinks() {
    const rl = this.app.metadataCache.resolvedLinks || {};
    const rev = new Map();
    for (const src of Object.keys(rl)) {
      const targets = rl[src];
      for (const t of Object.keys(targets)) {
        if (!rev.has(t)) rev.set(t, new Set());
        rev.get(t).add(src);
      }
    }
    return rev;
  }

  // あるノートの中で file を指しているリンク・埋め込みを位置付きで返す
  // { removable: [{start,end,line,original,link}], frontmatter: n }
  collectRefsInNote(noteFile, targetFile) {
    const cache = this.app.metadataCache.getFileCache(noteFile);
    const out = { removable: [], frontmatter: 0 };
    if (!cache) return out;
    const hits = (ref) => {
      const dest = this.app.metadataCache.getFirstLinkpathDest(ref.link, noteFile.path);
      return dest && dest.path === targetFile.path;
    };
    for (const ref of [...(cache.links || []), ...(cache.embeds || [])]) {
      if (!ref.position || !hits(ref)) continue;
      out.removable.push({
        start: ref.position.start.offset,
        end: ref.position.end.offset,
        line: ref.position.start.line,
        original: ref.original,
        link: ref.link,
      });
    }
    for (const ref of (cache.frontmatterLinks || [])) {
      if (hits(ref)) out.frontmatter++;
    }
    out.removable.sort((a, b) => a.start - b.start);
    return out;
  }

  // ノート本文から file への参照だけを消す（行が空になれば行ごと消す）
  async removeRefsFromNote(noteFile, targetFile) {
    const { removable } = this.collectRefsInNote(noteFile, targetFile);
    if (removable.length === 0) return 0;
    await this.app.vault.process(noteFile, (content) => {
      let out = content;
      // 後ろから消すとオフセットがずれない
      for (const r of [...removable].sort((a, b) => b.start - a.start)) {
        if (out.slice(r.start, r.end) !== r.original) continue; // キャッシュと本文がずれていたら触らない
        out = out.slice(0, r.start) + out.slice(r.end);
        const lineStart = out.lastIndexOf('\n', r.start - 1) + 1;
        const nl = out.indexOf('\n', lineStart);
        const lineEnd = nl === -1 ? out.length : nl;
        const rest = out.slice(lineStart, lineEnd);
        // 空行、または Excalidraw の「id: 」だけが残った行は行ごと消す
        if (rest.trim() === '' || /^[0-9A-Za-z_-]+:\s*$/.test(rest)) {
          out = out.slice(0, lineStart) + out.slice(nl === -1 ? lineEnd : lineEnd + 1);
        }
      }
      return out;
    });
    return removable.length;
  }

  // ノート本文の file への参照を newFile に張り替える（WebP変換用）
  async retargetRefsInNote(noteFile, oldFile, newFile) {
    const { removable } = this.collectRefsInNote(noteFile, oldFile);
    if (removable.length === 0) return 0;
    let changed = 0;
    await this.app.vault.process(noteFile, (content) => {
      let out = content;
      for (const r of [...removable].sort((a, b) => b.start - a.start)) {
        if (out.slice(r.start, r.end) !== r.original) continue;
        const newTarget = r.link.includes('/') ? newFile.path : newFile.name;
        let replaced = null;
        if (r.original.includes(r.link)) {
          replaced = r.original.replace(r.link, newTarget);
        } else {
          const enc = encodeURI(r.link);
          if (r.original.includes(enc)) replaced = r.original.replace(enc, encodeURI(newTarget));
        }
        if (replaced === null) continue;
        out = out.slice(0, r.start) + replaced + out.slice(r.end);
        changed++;
      }
      return out;
    });
    return changed;
  }

  // 「内部リンクを自動更新」設定（非公開API。読めなければ null）
  linksAutoUpdate() {
    try {
      const v = this.app.vault.getConfig && this.app.vault.getConfig('alwaysUpdateLinks');
      return typeof v === 'boolean' ? v : null;
    } catch (e) {
      return null;
    }
  }

  // ── 挿入ピッカー ─────────────────────────────────────
  startInsert(target) {
    const files = this.getSourceFiles();
    if (files.length === 0) {
      new Notice('Insert Image Plus: 対象ファイルが見つかりません。設定の種別トグル／フォルダを確認してください。');
      return;
    }

    // Step 1：カテゴリ（＝フィルタ軸）を選ぶ（接頭辞は設定「接頭辞の出し方」に従う）
    const prefixes = this.visiblePrefixes(files, 'insert');
    const categories = [];
    if ((this.settings.recent || []).length > 0) {
      categories.push({ id: '__recent__', label: '🕘 最近使った', count: this.settings.recent.length });
    }
    categories.push({ id: '__all__', label: '🔍 すべて', count: files.length });

    // 種別で絞る（有効かつ2種以上あるときだけ出す）
    const kindDefs = [
      { kind: 'image', label: '🖼 画像だけ' },
      { kind: 'excalidraw', label: '📐 Excalidraw だけ' },
      { kind: 'md', label: '📄 ノートだけ' },
    ];
    const kindCounts = {};
    for (const f of files) { const k = fileKind(f); kindCounts[k] = (kindCounts[k] || 0) + 1; }
    const presentKinds = kindDefs.filter((d) => kindCounts[d.kind] > 0);
    if (presentKinds.length >= 2) {
      for (const d of presentKinds) {
        categories.push({ id: 'kind:' + d.kind, label: d.label, count: kindCounts[d.kind] });
      }
    }

    for (const [prefix, count] of prefixes) {
      categories.push({ id: 'prefix:' + prefix, label: prefix, count });
    }

    new CategoryModal(this.app, categories, (cat) => {
      if (!cat) return;
      const filtered = this.filterByCategory(files, cat);
      this.openGrid(target, filtered, cat);
    }).open();
  }

  filterByCategory(files, cat) {
    if (cat.id === '__all__') return files;
    if (cat.id === '__recent__') {
      const map = new Map(files.map((f) => [f.path, f]));
      return (this.settings.recent || []).map((p) => map.get(p)).filter(Boolean);
    }
    if (cat.id.startsWith('kind:')) {
      const kind = cat.id.slice('kind:'.length);
      return files.filter((f) => fileKind(f) === kind);
    }
    if (cat.id.startsWith('prefix:')) {
      const prefix = cat.id.slice('prefix:'.length);
      return files.filter((f) => splitPrefix(f.basename).prefix === prefix);
    }
    return files;
  }

  openGrid(target, filtered, cat) {
    new ImageGridModal(this.app, this, {
      files: filtered,
      category: cat,
      onPick: (file) => this.insert(target, file),
      onBack: () => this.startInsert(target),
    }).open();
  }

  // 埋め込み用リンクターゲット（Excalidrawは .md を落とす）
  linkTarget(file) {
    const kind = fileKind(file);
    if (kind === 'image') return file.name;          // 例：icon - foo.png
    return file.basename;                             // 例：icon - foo.excalidraw / ノート名
  }

  // 設定どおりの挿入テキスト
  linkText(file) {
    const width = (this.settings.defaultWidth || '').trim();
    const base = this.linkTarget(file);
    const inner = width ? `${base}|${width}` : base;
    return this.settings.insertFormat === 'wikilink' ? `[[${inner}]]` : `![[${inner}]]`;
  }

  insert(target, file) {
    if (target.mode === 'excalidraw') {
      this.insertToExcalidraw(target.view, file);
    } else {
      this.insertToEditor(target.editor, file);
    }
  }

  // mdエディタ：![[…]] をテキスト挿入
  insertToEditor(editor, file) {
    editor.replaceSelection(this.linkText(file));
    this.pushRecent(file);
    new Notice(`挿入：${file.name}`);
  }

  // Excalidrawキャンバス：画像エレメントとして配置
  async insertToExcalidraw(view, file) {
    const ea = this.getEA();
    if (!ea) {
      new Notice('Excalidrawプラグインが見つかりません。');
      return;
    }
    if (fileKind(file) === 'md') {
      new Notice('Excalidrawへはノート(.md)は配置できません。画像かExcalidrawを選んでください。');
      return;
    }
    try {
      ea.reset();
      ea.setView(view);
      await ea.addImage(0, 0, file, true, true);
      await ea.addElementsToView(true, true);
      this.pushRecent(file);
      new Notice(`Excalidrawに配置：${file.name}`);
    } catch (e) {
      console.error('Insert Image Plus (Excalidraw) error:', e);
      new Notice('Excalidrawへの配置に失敗しました。コンソールを確認してください。');
    }
  }

  pushRecent(file) {
    const recent = (this.settings.recent || []).filter((p) => p !== file.path);
    recent.unshift(file.path);
    this.settings.recent = recent.slice(0, this.settings.recentLimit || 40);
    this.saveSettings();
  }

  // ── サムネ描画（ピッカーと管理画面で共用） ────────────────
  // thumbEl に file のサムネを描く。img は遅延（io に登録）。
  renderThumb(thumbEl, file, io) {
    const kind = fileKind(file);
    const wantExcaliThumb = kind === 'excalidraw' && this.settings.excalidrawThumbnails && this.getEA();
    if (kind === 'image') {
      const img = thumbEl.createEl('img');
      img.dataset.src = this.app.vault.getResourcePath(file);
      img.loading = 'lazy';
      if (io) io.observe(img); else img.src = img.dataset.src;
    } else if (wantExcaliThumb) {
      thumbEl.addClass('yosuke-ii-thumb--placeholder');
      thumbEl.dataset.exPath = file.path;
      thumbEl.createEl('div', { text: '📐', cls: 'yosuke-ii-emoji' });
      if (io) io.observe(thumbEl); else this.renderExcalidrawThumb(thumbEl);
    } else {
      thumbEl.addClass('yosuke-ii-thumb--placeholder');
      thumbEl.createEl('div', { text: kind === 'excalidraw' ? '📐' : '📄', cls: 'yosuke-ii-emoji' });
      thumbEl.createEl('div', { text: kind === 'excalidraw' ? 'Excalidraw' : 'Note', cls: 'yosuke-ii-kind' });
    }
  }

  // 見えた要素のサムネを遅延ロード（画像=src / Excalidraw=SVG生成）
  loadThumb(el) {
    if (el.tagName === 'IMG') {
      if (el.dataset.src && !el.src) el.src = el.dataset.src;
    } else if (el.dataset.exPath) {
      this.renderExcalidrawThumb(el);
    }
  }

  // Excalidrawを createSVG でその場描画（メモリのみ・ファイル生成なし）。SVG要素をキャッシュして複製する
  async renderExcalidrawThumb(thumb) {
    const path = thumb.dataset.exPath;
    const cache = this.svgCache;
    try {
      let svg = cache.get(path);
      if (svg === undefined) {
        const ea = this.getEA();
        if (!ea) return;
        svg = await ea.createSVG(path, false);
        if (svg) {
          svg.removeAttribute('width');
          svg.removeAttribute('height');
        }
        cache.set(path, svg || null);
      }
      if (!svg) return; // 生成失敗はキャッシュ済み → 📐のまま
      thumb.empty();
      thumb.removeClass('yosuke-ii-thumb--placeholder');
      const wrap = thumb.createDiv({ cls: 'yosuke-ii-svg' });
      wrap.appendChild(svg.cloneNode(true));
    } catch (e) {
      console.error('Insert Image Plus: Excalidrawサムネ生成エラー', path, e);
      cache.set(path, null); // 二度目は試さない
    }
  }

  // ── 1枚操作（管理画面から呼ぶ） ─────────────────────────
  openInObsidian(file) {
    this.app.workspace.getLeaf('tab').openFile(file);
  }

  openWithDefaultApp(file) {
    const fn = this.app.openWithDefaultApp;
    if (typeof fn !== 'function') { new Notice('この環境ではOS標準アプリで開けません。'); return; }
    fn.call(this.app, file.path);
  }

  showInFolder(file) {
    const fn = this.app.showInFolder;
    if (typeof fn !== 'function') { new Notice('この環境ではファイルの場所を表示できません。'); return; }
    fn.call(this.app, file.path);
  }

  async copyLink(file) {
    const text = this.linkText(file);
    try {
      await navigator.clipboard.writeText(text);
      new Notice(`コピー：${text}`);
    } catch (e) {
      new Notice('クリップボードに書けませんでした。');
    }
  }

  // リネーム（フォルダはそのまま。Obsidian がリンクを書き換える＝「内部リンクを自動更新」ON が前提）
  async renameFile(file, newBasenameWithoutExt) {
    const folder = file.parent && file.parent.path && file.parent.path !== '/' ? file.parent.path + '/' : '';
    const ext = fileKind(file) === 'excalidraw' && file.extension === 'md' ? 'excalidraw.md' : file.extension;
    let base = newBasenameWithoutExt.trim();
    if (ext === 'excalidraw.md') base = base.replace(/\.excalidraw$/i, '');
    if (!base) { new Notice('ファイル名を入力してください。'); return null; }
    if (/[\\/:*?"<>|]/.test(base)) { new Notice('使えない文字が入っています（\\ / : * ? " < > |）。'); return null; }
    const newPath = normalizePath(`${folder}${base}.${ext}`);
    if (newPath === file.path) return file;
    if (this.app.vault.getAbstractFileByPath(newPath)) { new Notice('同じ名前のファイルがあります。'); return null; }
    await this.app.fileManager.renameFile(file, newPath);
    new Notice(`リネーム：${base}.${ext}`);
    return this.app.vault.getAbstractFileByPath(newPath);
  }

  // 移動（同名衝突は止める）
  async moveFile(file, folder) {
    const dir = folder.path === '/' ? '' : folder.path + '/';
    const newPath = normalizePath(`${dir}${file.name}`);
    if (newPath === file.path) { new Notice('すでにそのフォルダにあります。'); return file; }
    if (this.app.vault.getAbstractFileByPath(newPath)) { new Notice('移動先に同じ名前のファイルがあります。'); return null; }
    await this.app.fileManager.renameFile(file, newPath);
    new Notice(`移動：${folder.path === '/' ? '（ルート）' : folder.path}`);
    return this.app.vault.getAbstractFileByPath(newPath);
  }

  // WebP変換：新ファイル作成 → 参照を張り替え → 元をゴミ箱へ
  async convertToWebp(file, refSources) {
    const ext = file.extension.toLowerCase();
    if (!WEBP_SOURCE_EXTS.includes(ext)) { new Notice(`この形式は変換しません：${file.name}`); return null; }
    if (this.webpSupported === false) { new Notice('この環境の描画エンジンはWebP書き出しに対応していません。'); return null; }
    let buf;
    try {
      buf = await this.encodeToWebp(file);
    } catch (e) {
      console.error('Insert Image Plus: WebP encode失敗', file.path, e);
      new Notice(`変換に失敗：${file.name}`);
      return null;
    }
    const folder = file.parent && file.parent.path && file.parent.path !== '/' ? file.parent.path + '/' : '';
    let newPath = normalizePath(`${folder}${file.basename}.webp`);
    let n = 1;
    while (this.app.vault.getAbstractFileByPath(newPath)) {
      newPath = normalizePath(`${folder}${file.basename} ${n}.webp`);
      n++;
    }
    const newFile = await this.app.vault.createBinary(newPath, buf);
    let changed = 0;
    for (const srcPath of refSources || []) {
      const note = this.app.vault.getAbstractFileByPath(srcPath);
      if (note instanceof TFile) changed += await this.retargetRefsInNote(note, file, newFile);
    }
    await this.app.fileManager.trashFile(file);
    new Notice(`WebPに変換：${newFile.name}（${humanSize(buf.byteLength)}・参照 ${changed} 件を更新）`);
    return newFile;
  }

  async encodeToWebp(file) {
    const buf = await this.app.vault.readBinary(file);
    const bitmap = await createImageBitmap(new Blob([buf]));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    if (bitmap.close) bitmap.close();
    const q = Math.min(1, Math.max(0.1, Number(this.settings.webpQuality) || 0.8));
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob null'))), 'image/webp', q);
    });
    if (blob.type !== 'image/webp') throw new Error('WebP未対応の環境');
    return await blob.arrayBuffer();
  }

  // 削除（ゴミ箱へ＝Obsidianの「削除したファイル」設定に従う）
  async trashFile(file) {
    await this.app.fileManager.trashFile(file);
    this.settings.recent = (this.settings.recent || []).filter((p) => p !== file.path);
    await this.saveSettings();
    new Notice(`削除：${file.name}`);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
};

// ── Step 1：カテゴリ選択 ─────────────────────────────
class CategoryModal extends FuzzySuggestModal {
  constructor(app, categories, onChoose) {
    super(app);
    this.categories = categories;
    this.onChoose = onChoose;
    this.setPlaceholder('カテゴリ（接頭辞）を選ぶ… 例：icon / logo');
  }
  getItems() { return this.categories; }
  getItemText(cat) { return `${cat.label} (${cat.count})`; }
  onChooseItem(cat) { this.onChoose(cat); }
}

// ── Step 2：ビジュアルグリッド（挿入ピッカー） ───────────────
class ImageGridModal extends Modal {
  constructor(app, plugin, { files, category, onPick, onBack }) {
    super(app);
    this.plugin = plugin;
    this.allFiles = files;
    this.category = category;
    this.onPick = onPick;
    this.onBack = onBack;
    this.rendered = 0;
    this.io = null;
    this.sentinelIo = null;
  }

  onOpen() {
    this.modalEl.addClass('yosuke-ii-modal');
    const { contentEl } = this;
    contentEl.empty();

    const header = contentEl.createEl('div', { cls: 'yosuke-ii-header' });
    const back = header.createEl('button', { text: '← 戻る', cls: 'yosuke-ii-back' });
    back.addEventListener('click', () => { this.close(); this.onBack(); });
    header.createEl('span', { text: this.category.label, cls: 'yosuke-ii-cat' });
    this.countEl = header.createEl('span', { cls: 'yosuke-ii-count' });

    this.search = contentEl.createEl('input', { type: 'text', cls: 'yosuke-ii-search' });
    this.search.placeholder = 'ファイル名で絞り込み…';
    this.search.addEventListener('input', () => this.applyFilter());
    this.search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (this.filtered.length > 0) this.pick(this.filtered[0]);
      } else if (e.key === 'Escape') {
        this.close();
      }
    });

    this.grid = contentEl.createEl('div', { cls: 'yosuke-ii-grid' });
    this.sentinel = contentEl.createEl('div', { cls: 'yosuke-ii-sentinel' });

    this.io = new IntersectionObserver((entries) => {
      for (const ent of entries) {
        if (ent.isIntersecting) {
          this.plugin.loadThumb(ent.target);
          this.io.unobserve(ent.target);
        }
      }
    }, { root: this.grid, rootMargin: '200px' });

    this.sentinelIo = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) this.renderMore();
    }, { root: this.grid, rootMargin: '300px' });
    this.sentinelIo.observe(this.sentinel);

    this.applyFilter();
    setTimeout(() => this.search.focus(), 0);
  }

  applyFilter() {
    const q = (this.search.value || '').toLowerCase().trim();
    this.rendered = 0;
    this.grid.empty();

    // 件数が多いカテゴリ（実質「すべて」）は検索ファースト
    const SEARCH_FIRST_THRESHOLD = 300;
    if (!q && this.allFiles.length > SEARCH_FIRST_THRESHOLD) {
      this.filtered = [];
      this.countEl.setText(`${this.allFiles.length} 件`);
      this.grid.createEl('div', {
        text: `🔍 キーワードで検索してね（${this.allFiles.length} 件・多すぎるので全表示はしません）`,
        cls: 'yosuke-ii-hint',
      });
      return;
    }

    this.filtered = q
      ? this.allFiles.filter((f) => f.basename.toLowerCase().includes(q))
      : this.allFiles.slice();
    this.countEl.setText(`${this.filtered.length} 件`);
    this.renderMore();
  }

  renderMore() {
    const batch = this.plugin.settings.batchSize || 80;
    const end = Math.min(this.rendered + batch, this.filtered.length);
    for (let i = this.rendered; i < end; i++) {
      this.renderCell(this.filtered[i]);
    }
    this.rendered = end;
  }

  renderCell(file) {
    const kind = fileKind(file);
    const cell = this.grid.createEl('div', { cls: 'yosuke-ii-cell' });
    cell.setAttr('title', file.name);
    cell.addEventListener('click', () => this.pick(file));

    const thumb = cell.createEl('div', { cls: 'yosuke-ii-thumb' });
    this.plugin.renderThumb(thumb, file, this.io);

    // 名前（接頭辞は落として内容だけ表示）
    let display = file.basename;
    if (kind === 'excalidraw') display = display.replace(/\.excalidraw$/i, '');
    display = splitPrefix(display).body;
    cell.createEl('div', { text: display, cls: 'yosuke-ii-name' });
  }

  pick(file) {
    this.close();
    this.onPick(file);
  }

  onClose() {
    if (this.io) this.io.disconnect();
    if (this.sentinelIo) this.sentinelIo.disconnect();
    this.contentEl.empty();
  }
}

// ── 管理画面（タブとして開く） ───────────────────────────
class ImageManagerView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.folder = '';          // '' = すべて
    this.prefix = null;        // null = すべて / '__none__' = 接頭辞なし / 文字列
    this.query = '';
    this.sortKey = 'name';     // 'name' | 'mtime' | 'size' | 'refs'
    this.sortDesc = false;
    this.rendered = 0;
    this.io = null;
    this.sentinelIo = null;
    this.refreshTimer = null;
    this.detail = null;        // 開いている DetailModal
  }

  getViewType() { return MANAGER_VIEW_TYPE; }
  getDisplayText() { return 'Insert Image Plus'; }
  getIcon() { return 'gallery-thumbnails'; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('yosuke-im');

    this.topEl = root.createDiv({ cls: 'yosuke-im-top' });
    this.gridWrap = root.createDiv({ cls: 'yosuke-im-gridwrap' });
    this.grid = this.gridWrap.createDiv({ cls: 'yosuke-im-grid' });
    this.sentinel = this.gridWrap.createDiv({ cls: 'yosuke-ii-sentinel' });

    this.io = new IntersectionObserver((entries) => {
      for (const ent of entries) {
        if (ent.isIntersecting) {
          this.plugin.loadThumb(ent.target);
          this.io.unobserve(ent.target);
        }
      }
    }, { root: this.gridWrap, rootMargin: '200px' });
    this.sentinelIo = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) this.renderMore();
    }, { root: this.gridWrap, rootMargin: '300px' });
    this.sentinelIo.observe(this.sentinel);

    // Vault の変化で再描画（まとめて 300ms 後）
    const schedule = () => {
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(() => this.refresh(), 300);
    };
    this.registerEvent(this.app.vault.on('create', schedule));
    this.registerEvent(this.app.vault.on('delete', schedule));
    this.registerEvent(this.app.vault.on('rename', schedule));
    this.registerEvent(this.app.metadataCache.on('resolved', schedule));

    this.setupDrop(root);
    this.refresh();
  }

  // ── OSからのドラッグ＆ドロップで画像を追加（Obsidian内部のドラッグは触らない） ──
  setupDrop(root) {
    this.dropOverlay = root.createDiv({ cls: 'yosuke-im-drop' });
    this.dropOverlay.createDiv({ cls: 'yosuke-im-drop-icon' });
    setIcon(this.dropOverlay.querySelector('.yosuke-im-drop-icon'), 'image-plus');
    this.dropText = this.dropOverlay.createDiv({ cls: 'yosuke-im-drop-text' });

    const hasOsFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    let depth = 0;
    this.registerDomEvent(root, 'dragenter', (e) => {
      if (!hasOsFiles(e)) return;
      e.preventDefault();
      depth++;
      this.dropText.setText(`ここにドロップして追加 → ${this.dropTargetLabel()}`);
      root.addClass('is-dragover');
    });
    this.registerDomEvent(root, 'dragover', (e) => {
      if (!hasOsFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    this.registerDomEvent(root, 'dragleave', (e) => {
      if (!hasOsFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) root.removeClass('is-dragover');
    });
    this.registerDomEvent(root, 'drop', (e) => {
      if (!hasOsFiles(e)) return;
      e.preventDefault();
      depth = 0;
      root.removeClass('is-dragover');
      this.handleDrop(Array.from(e.dataTransfer.files || []));
    });
  }

  // 保存先：選択中のフォルダ。「すべて」のときは Obsidian の添付ファイル既定フォルダ
  dropTargetFolder() {
    if (this.folder && this.folder !== '/') return this.folder;
    return null;
  }
  dropTargetLabel() {
    const f = this.dropTargetFolder();
    return f ? f : '添付ファイルの既定フォルダ';
  }

  async handleDrop(files) {
    const images = files.filter((f) => IMAGE_EXTS.includes((f.name.split('.').pop() || '').toLowerCase()));
    if (images.length === 0) {
      new Notice('画像ファイル（png / jpg / svg / webp / gif / avif / bmp）だけ追加できます。');
      return;
    }
    if (images.length < files.length) new Notice(`画像以外の ${files.length - images.length} 件は飛ばします。`);
    const prefixes = this.plugin.detectPrefixes(this.allFiles).map(([p]) => p);
    const current = this.prefix && this.prefix !== '__none__' ? this.prefix : '';
    new DropNameModal(this.app, images, prefixes, current, this.dropTargetLabel(), async (prefix, singleBody) => {
      let done = 0;
      for (const f of images) {
        try {
          const ext = (f.name.split('.').pop() || '').toLowerCase();
          const origBase = f.name.replace(/\.[^.]+$/, '');
          const body = (images.length === 1 && singleBody) ? singleBody : origBase;
          const base = prefix ? `${prefix}${PREFIX_SEP}${body}` : body;
          const path = await this.resolveDropPath(base, ext);
          const buf = await f.arrayBuffer();
          await this.app.vault.createBinary(path, buf);
          done++;
        } catch (err) {
          console.error('Insert Image Plus: ドロップ追加に失敗', f.name, err);
          new Notice(`追加に失敗：${f.name}`);
        }
      }
      if (done > 0) new Notice(`${done} 件を追加しました → ${this.dropTargetLabel()}`);
      if (prefix) this.prefix = prefix;
    }).open();
  }

  // 保存パスを決める（同名があれば末尾に番号）
  async resolveDropPath(base, ext) {
    const folder = this.dropTargetFolder();
    if (!folder) {
      // 添付ファイルの既定フォルダ（Obsidian設定に従う・衝突回避も任せる）
      return await this.app.fileManager.getAvailablePathForAttachment(`${base}.${ext}`, '');
    }
    let path = normalizePath(`${folder}/${base}.${ext}`);
    let n = 1;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`${folder}/${base} ${n}.${ext}`);
      n++;
    }
    return path;
  }

  async onClose() {
    if (this.io) this.io.disconnect();
    if (this.sentinelIo) this.sentinelIo.disconnect();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
  }

  // データを取り直して全部描く
  refresh() {
    this.allFiles = this.plugin.getSourceFiles();
    this.reverse = this.plugin.buildReverseLinks();
    this.renderTop();
    this.applyFilter();
    if (this.detail) this.detail.refresh();
  }

  refCount(file) {
    const s = this.reverse.get(file.path);
    return s ? s.size : 0;
  }
  refSources(file) {
    return [...(this.reverse.get(file.path) || [])].sort();
  }

  folderOf(f) { return f.parent && f.parent.path ? f.parent.path : '/'; }

  // フォルダ候補：対象ファイルの親フォルダ（重複なし・パス順）
  folderOptions() {
    const set = new Set();
    for (const f of this.allFiles) set.add(this.folderOf(f));
    return [...set].sort((a, b) => a.localeCompare(b, 'ja'));
  }

  filesInFolder() {
    if (!this.folder) return this.allFiles;
    return this.allFiles.filter((f) => this.folderOf(f) === this.folder);
  }

  // 接頭辞候補（モードに従う）
  prefixOptions(files) {
    return this.plugin.visiblePrefixes(files, 'manager');
  }

  renderTop() {
    const top = this.topEl;
    top.empty();

    // タイトル：プラグイン名、その下に画面名
    const title = top.createDiv({ cls: 'yosuke-im-title' });
    title.createDiv({ cls: 'yosuke-im-brand', text: 'Insert Image Plus' });
    title.createDiv({ cls: 'yosuke-im-sub', text: '画像を管理する' });

    // 1段目：フォルダ／検索／並び替え／件数
    const row1 = top.createDiv({ cls: 'yosuke-im-row' });
    const folderSel = row1.createEl('select', { cls: 'dropdown yosuke-im-folder' });
    folderSel.createEl('option', { value: '', text: `すべてのフォルダ（${this.allFiles.length}）` });
    for (const dir of this.folderOptions()) {
      const n = this.allFiles.filter((f) => this.folderOf(f) === dir).length;
      folderSel.createEl('option', { value: dir, text: `${dir === '/' ? '（ルート）' : dir}（${n}）` });
    }
    folderSel.value = this.folder;
    folderSel.addEventListener('change', () => { this.folder = folderSel.value; this.prefix = null; this.renderTop(); this.applyFilter(); });

    const searchWrap = row1.createDiv({ cls: 'yosuke-im-searchwrap' });
    const sIcon = searchWrap.createSpan({ cls: 'yosuke-im-searchicon' }); setIcon(sIcon, 'search');
    const search = searchWrap.createEl('input', { type: 'search', cls: 'yosuke-im-search' });
    search.placeholder = 'ファイル名で絞り込み…';
    search.value = this.query;
    search.addEventListener('input', () => { this.query = search.value; this.applyFilter(); });

    const sortSel = row1.createEl('select', { cls: 'dropdown yosuke-im-sort' });
    for (const [k, label] of [['name', '名前順'], ['ctime', '作成日順'], ['mtime', '更新日順'], ['size', 'サイズ順'], ['refs', '参照数順']]) {
      sortSel.createEl('option', { value: k, text: label });
    }
    sortSel.value = this.sortKey;
    sortSel.addEventListener('change', () => { this.sortKey = sortSel.value; this.applyFilter(); });
    const dirBtn = row1.createEl('button', { cls: 'clickable-icon yosuke-im-iconbtn' });
    setIcon(dirBtn, this.sortDesc ? 'arrow-down-wide-narrow' : 'arrow-up-narrow-wide');
    dirBtn.setAttr('aria-label', this.sortDesc ? '降順' : '昇順');
    dirBtn.addEventListener('click', () => { this.sortDesc = !this.sortDesc; this.renderTop(); this.applyFilter(); });

    this.countEl = row1.createSpan({ cls: 'yosuke-im-count' });

    // 2段目：接頭辞チップ（＝この画面の主役）
    const files = this.filesInFolder();
    const prefixes = this.prefixOptions(files);
    const mode = this.plugin.settings.prefixMode || 'auto';
    if (mode !== 'off') {
      const row2 = top.createDiv({ cls: 'yosuke-im-row yosuke-im-chips' });
      const chip = (label, value, count) => {
        const b = row2.createEl('button', { cls: 'yosuke-im-chip' });
        b.createSpan({ text: label });
        if (count !== undefined) b.createSpan({ cls: 'yosuke-im-chip-n', text: String(count) });
        if (this.prefix === value) b.addClass('is-active');
        b.addEventListener('click', () => { this.prefix = value; this.renderTop(); this.applyFilter(); });
      };
      chip('すべて', null, files.length);
      for (const [p, n] of prefixes) chip(p, p, n);
      const none = files.filter((f) => !splitPrefix(f.basename).prefix).length;
      if (none > 0 && prefixes.length > 0) chip('接頭辞なし', '__none__', none);
      if (prefixes.length === 0) {
        row2.createSpan({
          cls: 'yosuke-im-muted',
          text: mode === 'whitelist' ? '指定の接頭辞に一致するファイルがありません（設定で追加）' : '「接頭辞 - 内容」の形のファイルがありません',
        });
      }
    }
  }

  sortFiles(files) {
    const k = this.sortKey;
    const cmp = (a, b) => {
      if (k === 'ctime') return a.stat.ctime - b.stat.ctime;
      if (k === 'mtime') return a.stat.mtime - b.stat.mtime;
      if (k === 'size') return a.stat.size - b.stat.size;
      if (k === 'refs') return this.refCount(a) - this.refCount(b) || a.basename.localeCompare(b.basename, 'ja');
      return a.basename.localeCompare(b.basename, 'ja');
    };
    const out = files.slice().sort(cmp);
    return this.sortDesc ? out.reverse() : out;
  }

  applyFilter() {
    let files = this.filesInFolder();
    if (this.prefix === '__none__') files = files.filter((f) => !splitPrefix(f.basename).prefix);
    else if (this.prefix) files = files.filter((f) => splitPrefix(f.basename).prefix === this.prefix);
    const q = this.query.toLowerCase().trim();
    if (q) files = files.filter((f) => f.basename.toLowerCase().includes(q));
    this.filtered = this.sortFiles(files);
    this.countEl.setText(`${files.length} 件`);
    this.rendered = 0;
    this.grid.empty();
    if (files.length === 0) {
      this.grid.createDiv({ text: '該当するファイルがありません', cls: 'yosuke-ii-hint' });
      return;
    }
    this.renderMore();
  }

  renderMore() {
    if (!this.filtered) return;
    const batch = this.plugin.settings.batchSize || 80;
    const end = Math.min(this.rendered + batch, this.filtered.length);
    for (let i = this.rendered; i < end; i++) this.renderCell(this.filtered[i]);
    this.rendered = end;
  }

  renderCell(file) {
    const kind = fileKind(file);
    const card = this.grid.createDiv({ cls: 'yosuke-im-card' });
    card.dataset.path = file.path;
    card.setAttr('title', file.path);
    card.addEventListener('click', () => this.openDetail(file));
    card.addEventListener('dblclick', (e) => { e.stopPropagation(); this.plugin.openInObsidian(file); });

    // サムネ枠
    const frame = card.createDiv({ cls: 'yosuke-im-frame' });
    const thumb = frame.createDiv({ cls: 'yosuke-ii-thumb yosuke-im-thumb' });
    this.plugin.renderThumb(thumb, file, this.io);

    // 左上：参照数／右上：種別
    if (this.plugin.settings.showRefBadge) {
      const n = this.refCount(file);
      const badge = frame.createDiv({ cls: 'yosuke-im-badge' + (n === 0 ? ' is-zero' : '') });
      badge.setText(`${n} 参照`);
      badge.setAttr('aria-label', `検出できた参照 ${n}`);
    }
    frame.createDiv({ cls: 'yosuke-im-ext', text: kind === 'excalidraw' ? 'EXCALIDRAW' : file.extension.toUpperCase() });

    // ホバー操作（4つ）
    const tools = frame.createDiv({ cls: 'yosuke-im-tools' });
    const tool = (icon, label, fn) => {
      const b = tools.createEl('button', { cls: 'clickable-icon yosuke-im-tool' });
      setIcon(b, icon);
      b.setAttr('aria-label', label);
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    };
    tool('file', 'Obsidianで開く', () => this.plugin.openInObsidian(file));
    tool('copy', 'リンクをコピー', () => this.plugin.copyLink(file));
    tool('pencil', 'リネーム', () => this.openRename(file));
    tool('trash', '削除', () => this.confirmDelete(file));

    // 名前（接頭辞はチップ・内容は本文）
    let display = file.basename;
    if (kind === 'excalidraw') display = display.replace(/\.excalidraw$/i, '');
    const { prefix, body } = splitPrefix(display);
    const nameRow = card.createDiv({ cls: 'yosuke-im-cardname' });
    if (prefix) nameRow.createSpan({ cls: 'yosuke-im-prefix', text: prefix });
    nameRow.createSpan({ cls: 'yosuke-im-cardbody', text: prefix ? body : display });

    // メタ（サイズ・更新日）
    const meta = card.createDiv({ cls: 'yosuke-im-cardmeta' });
    meta.createSpan({ text: humanSize(file.stat.size) });
    meta.createSpan({ text: formatDate(file.stat.mtime).slice(0, 10) });
  }

  // ── 詳細（モーダル） ──
  openDetail(file) {
    if (this.detail) this.detail.close();
    this.detail = new DetailModal(this.app, this.plugin, this, file);
    this.detail.open();
  }

  // ── 操作（カード・詳細の両方から呼ぶ） ──
  openRename(file, after) {
    const prefixes = this.plugin.detectPrefixes(this.allFiles).map(([p]) => p);
    new RenameModal(this.app, file, prefixes, async (newBase) => {
      const nf = await this.plugin.renameFile(file, newBase);
      if (after) after(nf instanceof TFile ? nf : null);
    }).open();
  }

  openMove(file, after) {
    new FolderSuggestModal(this.app, async (folder) => {
      const nf = await this.plugin.moveFile(file, folder);
      if (after) after(nf instanceof TFile ? nf : null);
    }).open();
  }

  confirmWebp(file, after) {
    const refs = this.refSources(file);
    const lines = [
      `${file.name} を WebP に変換します。`,
      `参照 ${refs.length} 件のリンクを新しいファイル名に張り替え、元ファイルはゴミ箱へ移します。`,
      `品質：${Math.round((Number(this.plugin.settings.webpQuality) || 0.8) * 100)}%（設定で変更できます）`,
    ];
    new ConfirmModal(this.app, 'WebPに変換', lines, refs, 'WebPに変換', async () => {
      const nf = await this.plugin.convertToWebp(file, refs);
      if (after) after(nf instanceof TFile ? nf : null);
    }).open();
  }

  confirmDelete(file, after) {
    const sources = this.refSources(file);
    let fmCount = 0;
    for (const src of sources) {
      const note = this.app.vault.getAbstractFileByPath(src);
      if (note instanceof TFile) fmCount += this.plugin.collectRefsInNote(note, file).frontmatter;
    }
    if (fmCount > 0) {
      new Notice(`frontmatter 内の参照が ${fmCount} 件あります。手で外してから削除してください。`);
      return;
    }
    const lines = sources.length === 0
      ? [`${file.name} をゴミ箱へ移します。`]
      : [`このファイルは ${sources.length} 件のノートから参照されています。`,
         `参照（リンク・埋め込み）を消してから ${file.name} をゴミ箱へ移します。`,
         'Canvas / frontmatterの素の文字列 / コードブロック内の参照は消えません。'];
    new ConfirmModal(this.app, sources.length === 0 ? '削除' : '参照も消して削除', lines, sources,
      sources.length === 0 ? '削除する' : '参照を消して削除する', async () => {
        let removed = 0;
        for (const src of sources) {
          const note = this.app.vault.getAbstractFileByPath(src);
          if (note instanceof TFile) removed += await this.plugin.removeRefsFromNote(note, file);
        }
        await this.plugin.trashFile(file);
        if (sources.length > 0) new Notice(`参照 ${removed} 件を消しました`);
        if (after) after(null);
      }, true).open();
  }

  // 参照ノートを開き、該当行へ
  async jumpToRef(srcPath, file) {
    const note = this.app.vault.getAbstractFileByPath(srcPath);
    if (!(note instanceof TFile)) return;
    const leaf = this.app.workspace.getLeaf('tab');
    // Excalidraw は行の概念が無い（eState を渡すと「要素が見つからない」と出る）→ そのまま開く
    if (this.plugin.isExcalidrawFile(note)) { await leaf.openFile(note); return; }
    const { removable } = this.plugin.collectRefsInNote(note, file);
    const line = removable.length > 0 ? removable[0].line : 0;
    await leaf.openFile(note, { eState: { line } });
  }
}

// ── ドロップ時の命名（接頭辞を選ぶ・1枚なら内容も編集） ───────────
class DropNameModal extends Modal {
  constructor(app, files, prefixes, currentPrefix, targetLabel, onSubmit) {
    super(app);
    this.files = files; this.prefixes = prefixes; this.currentPrefix = currentPrefix;
    this.targetLabel = targetLabel; this.onSubmit = onSubmit;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('yosuke-im-modal');
    const single = this.files.length === 1;
    contentEl.createEl('h3', { text: single ? '画像を追加' : `${this.files.length} 件の画像を追加` });
    contentEl.createEl('p', { cls: 'yosuke-im-muted', text: `保存先：${this.targetLabel}` });

    const row = contentEl.createDiv({ cls: 'yosuke-im-rename' });
    const sel = row.createEl('select', { cls: 'dropdown' });
    sel.createEl('option', { value: '', text: '（接頭辞なし）' });
    for (const p of this.prefixes) sel.createEl('option', { value: p, text: p });
    sel.createEl('option', { value: '__new__', text: '＋ 新しい接頭辞…' });
    sel.value = this.currentPrefix && this.prefixes.includes(this.currentPrefix) ? this.currentPrefix : '';
    const newPrefix = row.createEl('input', { type: 'text', cls: 'yosuke-im-newprefix' });
    newPrefix.placeholder = '新しい接頭辞';
    newPrefix.hidden = true;
    row.createSpan({ text: PREFIX_SEP.trim(), cls: 'yosuke-im-sep' });
    const bodyInput = row.createEl('input', { type: 'text', cls: 'yosuke-im-body-input' });
    const origBase = this.files[0].name.replace(/\.[^.]+$/, '');
    bodyInput.value = single ? origBase : '';
    bodyInput.placeholder = single ? '内容' : '（複数：元のファイル名をそのまま使います）';
    bodyInput.disabled = !single;

    const preview = contentEl.createDiv({ cls: 'yosuke-im-muted yosuke-im-preview-name' });
    const prefixValue = () => (sel.value === '__new__' ? newPrefix.value.trim() : sel.value);
    const updatePreview = () => {
      const p = prefixValue();
      const sample = single ? (bodyInput.value.trim() || origBase) : origBase;
      const ext = this.files[0].name.split('.').pop();
      preview.setText(`→ ${p ? p + PREFIX_SEP : ''}${sample}.${ext}${single ? '' : ' など'}`);
    };
    sel.addEventListener('change', () => { newPrefix.hidden = sel.value !== '__new__'; if (!newPrefix.hidden) newPrefix.focus(); updatePreview(); });
    newPrefix.addEventListener('input', updatePreview);
    bodyInput.addEventListener('input', updatePreview);
    updatePreview();

    const submit = async () => { const p = prefixValue(); const b = bodyInput.value.trim(); this.close(); await this.onSubmit(p, b); };
    bodyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    const btns = contentEl.createDiv({ cls: 'yosuke-im-modal-btns' });
    const ok = btns.createEl('button', { text: '追加', cls: 'mod-cta' });
    ok.addEventListener('click', submit);
    const cancel = btns.createEl('button', { text: 'キャンセル' });
    cancel.addEventListener('click', () => this.close());
    setTimeout(() => { if (single) { bodyInput.focus(); bodyInput.select(); } else sel.focus(); }, 0);
  }
  onClose() { this.contentEl.empty(); }
}

// ── 詳細モーダル：大きなプレビュー＋参照＋操作＋詳細 ───────────
class DetailModal extends Modal {
  constructor(app, plugin, view, file) {
    super(app);
    this.plugin = plugin;
    this.view = view;
    this.file = file;
  }

  onOpen() {
    this.modalEl.addClass('yosuke-im-detailmodal');
    this.render();
  }

  // ファイルが差し替わった（リネーム・変換）ときに追従
  swap(newFile) {
    if (newFile) { this.file = newFile; this.render(); }
    else this.close();
  }

  refresh() {
    const still = this.app.vault.getAbstractFileByPath(this.file.path);
    if (still instanceof TFile) { this.file = still; this.render(); }
    else this.close();
  }

  render() {
    const { contentEl } = this;
    contentEl.empty();
    const file = this.file;
    const kind = fileKind(file);
    const refs = this.view.refSources(file);

    // ヘッダ：接頭辞チップ＋名前
    const head = contentEl.createDiv({ cls: 'yosuke-im-dhead' });
    let display = file.basename;
    if (kind === 'excalidraw') display = display.replace(/\.excalidraw$/i, '');
    const { prefix, body } = splitPrefix(display);
    if (prefix) head.createSpan({ cls: 'yosuke-im-prefix yosuke-im-prefix--lg', text: prefix });
    head.createSpan({ cls: 'yosuke-im-dtitle', text: prefix ? body : display });
    head.createSpan({ cls: 'yosuke-im-ext yosuke-im-ext--static', text: kind === 'excalidraw' ? 'EXCALIDRAW' : file.extension.toUpperCase() });

    // 本体：左プレビュー／右サイド
    const main = contentEl.createDiv({ cls: 'yosuke-im-dmain' });
    const stage = main.createDiv({ cls: 'yosuke-im-stage' });
    this.plugin.renderThumb(stage, file, null);

    const side = main.createDiv({ cls: 'yosuke-im-side' });

    // 参照
    side.createDiv({ cls: 'yosuke-im-section', text: `検出できた参照 ${refs.length}` });
    if (refs.length === 0) {
      side.createDiv({ cls: 'yosuke-im-muted', text: 'Markdown内のリンク・埋め込みからは見つかりませんでした。' });
    } else {
      const list = side.createDiv({ cls: 'yosuke-im-reflist' });
      for (const src of refs) {
        const item = list.createDiv({ cls: 'yosuke-im-refitem' });
        item.createDiv({ cls: 'yosuke-im-refname', text: src.split('/').pop().replace(/\.md$/, '') });
        item.createDiv({ cls: 'yosuke-im-refpath', text: src });
        item.addEventListener('click', () => { this.close(); this.view.jumpToRef(src, file); });
      }
    }
    side.createDiv({ cls: 'yosuke-im-muted yosuke-im-note', text: '※ Canvas / frontmatterの素の文字列 / コードブロック内は検出できません。' });

    // 操作
    const act = side.createDiv({ cls: 'yosuke-im-actions' });
    const btn = (label, icon, onClick, opts = {}) => {
      const b = act.createEl('button', { cls: 'yosuke-im-btn' + (opts.danger ? ' mod-warning' : '') });
      const i = b.createSpan({ cls: 'yosuke-im-btn-icon' }); setIcon(i, icon);
      b.createSpan({ text: label });
      if (opts.disabled) { b.disabled = true; if (opts.reason) b.setAttr('title', opts.reason); }
      else b.addEventListener('click', onClick);
      return b;
    };
    const after = (nf) => this.swap(nf);

    act.createDiv({ cls: 'yosuke-im-section', text: '開く' });
    btn('Obsidianで開く', 'file', () => { this.close(); this.plugin.openInObsidian(file); });
    btn('OS標準アプリで開く', 'external-link', () => this.plugin.openWithDefaultApp(file));
    btn('ファイルの場所を表示', 'folder-open', () => this.plugin.showInFolder(file));
    btn('リンクをコピー', 'copy', () => this.plugin.copyLink(file));

    act.createDiv({ cls: 'yosuke-im-section', text: '整える' });
    const auto = this.plugin.linksAutoUpdate();
    const linkGate = auto === true ? null
      : auto === false
        ? 'Obsidian設定「ファイルとリンク → 内部リンクを自動更新」をONにすると使えます（OFFだとリンクが切れるため）'
        : 'リンク自動更新の設定を確認できないため無効にしています';
    btn('リネーム', 'pencil', () => this.view.openRename(file, after), { disabled: !!linkGate, reason: linkGate });
    btn('移動', 'folder-input', () => this.view.openMove(file, after), { disabled: !!linkGate, reason: linkGate });
    if (linkGate) act.createDiv({ cls: 'yosuke-im-muted yosuke-im-note', text: linkGate });
    if (kind === 'image' && WEBP_SOURCE_EXTS.includes(file.extension.toLowerCase())) {
      const sup = this.plugin.webpSupported;
      const reason = sup === false ? 'この環境の描画エンジンはWebP書き出しに対応していません' : sup === null ? '対応確認中…' : null;
      btn('WebPに変換', 'image-down', () => this.view.confirmWebp(file, after), { disabled: !!reason, reason });
    }

    act.createDiv({ cls: 'yosuke-im-section', text: '削除' });
    if (refs.length === 0) {
      btn('削除（ゴミ箱へ）', 'trash', () => this.view.confirmDelete(file, after), { danger: true });
    } else {
      btn('削除', 'trash', null, { disabled: true, reason: `参照が ${refs.length} 件あるため削除できません` });
      btn('参照も消して削除…', 'trash-2', () => this.view.confirmDelete(file, after), { danger: true });
    }

    // 詳細
    const info = contentEl.createDiv({ cls: 'yosuke-im-info' });
    info.createDiv({ cls: 'yosuke-im-section', text: '詳細' });
    const table = info.createDiv({ cls: 'yosuke-im-table' });
    const row = (k, v) => {
      const r = table.createDiv({ cls: 'yosuke-im-trow' });
      r.createSpan({ cls: 'yosuke-im-tk', text: k });
      r.createSpan({ cls: 'yosuke-im-tv', text: v });
    };
    row('パス', file.path);
    row('サイズ', humanSize(file.stat.size));
    row('作成', formatDate(file.stat.ctime));
    row('更新', formatDate(file.stat.mtime));
  }

  onClose() {
    this.contentEl.empty();
    if (this.view.detail === this) this.view.detail = null;
  }
}

// ── リネーム（命名規則アシスト：接頭辞 ＋ 内容） ─────────────
class RenameModal extends Modal {
  constructor(app, file, prefixes, onSubmit) {
    super(app);
    this.file = file;
    this.prefixes = prefixes;
    this.onSubmit = onSubmit;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('yosuke-im-modal');
    contentEl.createEl('h3', { text: 'リネーム' });
    let base = this.file.basename;
    if (fileKind(this.file) === 'excalidraw') base = base.replace(/\.excalidraw$/i, '');
    const { prefix, body } = splitPrefix(base);

    const row = contentEl.createDiv({ cls: 'yosuke-im-rename' });
    const sel = row.createEl('select', { cls: 'dropdown' });
    sel.createEl('option', { value: '', text: '（接頭辞なし）' });
    for (const p of this.prefixes) sel.createEl('option', { value: p, text: p });
    sel.createEl('option', { value: '__new__', text: '＋ 新しい接頭辞…' });
    sel.value = prefix && this.prefixes.includes(prefix) ? prefix : '';
    const newPrefix = row.createEl('input', { type: 'text', cls: 'yosuke-im-newprefix' });
    newPrefix.placeholder = '新しい接頭辞';
    newPrefix.hidden = true;
    if (prefix && !this.prefixes.includes(prefix)) { sel.value = '__new__'; newPrefix.hidden = false; newPrefix.value = prefix; }
    row.createSpan({ text: PREFIX_SEP.trim(), cls: 'yosuke-im-sep' });
    const bodyInput = row.createEl('input', { type: 'text', cls: 'yosuke-im-body-input' });
    bodyInput.value = body;
    bodyInput.placeholder = '内容';

    sel.addEventListener('change', () => {
      newPrefix.hidden = sel.value !== '__new__';
      if (!newPrefix.hidden) newPrefix.focus();
      updatePreview();
    });
    const preview = contentEl.createDiv({ cls: 'yosuke-im-muted yosuke-im-preview-name' });
    const compose = () => {
      const p = sel.value === '__new__' ? newPrefix.value.trim() : sel.value;
      const b = bodyInput.value.trim();
      return p ? `${p}${PREFIX_SEP}${b}` : b;
    };
    const ext = fileKind(this.file) === 'excalidraw' && this.file.extension === 'md' ? 'excalidraw.md' : this.file.extension;
    const updatePreview = () => preview.setText(`→ ${compose()}.${ext}`);
    newPrefix.addEventListener('input', updatePreview);
    bodyInput.addEventListener('input', updatePreview);
    updatePreview();

    const submit = async () => { const v = compose(); this.close(); await this.onSubmit(v); };
    bodyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    const btns = contentEl.createDiv({ cls: 'yosuke-im-modal-btns' });
    const ok = btns.createEl('button', { text: 'リネーム', cls: 'mod-cta' });
    ok.addEventListener('click', submit);
    const cancel = btns.createEl('button', { text: 'キャンセル' });
    cancel.addEventListener('click', () => this.close());
    setTimeout(() => { bodyInput.focus(); bodyInput.select(); }, 0);
  }
  onClose() { this.contentEl.empty(); }
}

// ── 移動先フォルダ選択 ───────────────────────────────
class FolderSuggestModal extends FuzzySuggestModal {
  constructor(app, onChoose) {
    super(app);
    this.onChoose = onChoose;
    this.setPlaceholder('移動先フォルダを選ぶ…');
  }
  getItems() {
    return this.app.vault.getAllLoadedFiles()
      .filter((f) => f instanceof TFolder)
      .sort((a, b) => a.path.localeCompare(b.path, 'ja'));
  }
  getItemText(folder) { return folder.path === '/' ? '（ルート）' : folder.path; }
  onChooseItem(folder) { this.onChoose(folder); }
}

// ── 確認ダイアログ（対象ノート一覧つき） ───────────────
class ConfirmModal extends Modal {
  constructor(app, title, lines, sources, okLabel, onConfirm, danger = false) {
    super(app);
    this.title = title; this.lines = lines; this.sources = sources;
    this.okLabel = okLabel; this.onConfirm = onConfirm; this.danger = danger;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('yosuke-im-modal');
    contentEl.createEl('h3', { text: this.title });
    for (const l of this.lines) contentEl.createEl('p', { text: l });
    if (this.sources.length > 0) {
      const ul = contentEl.createEl('ul', { cls: 'yosuke-im-reflist' });
      for (const s of this.sources) ul.createEl('li', { text: s });
    }
    const btns = contentEl.createDiv({ cls: 'yosuke-im-modal-btns' });
    const ok = btns.createEl('button', { text: this.okLabel, cls: this.danger ? 'mod-warning' : 'mod-cta' });
    ok.addEventListener('click', async () => { this.close(); await this.onConfirm(); });
    const cancel = btns.createEl('button', { text: 'キャンセル' });
    cancel.addEventListener('click', () => this.close());
  }
  onClose() { this.contentEl.empty(); }
}

// ── 設定タブ ────────────────────────────────────────
class YosukeInsertImageSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    // 種別トグル
    new Setting(containerEl).setName('対象にする種別').setHeading();
    new Setting(containerEl)
      .setName('画像（png / jpg / svg / webp / gif / avif / bmp）')
      .addToggle((t) => t.setValue(this.plugin.settings.includeImages).onChange(async (v) => {
        this.plugin.settings.includeImages = v; await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName('Excalidraw（.excalidraw / .excalidraw.md）')
      .setDesc('埋め込むと図がそのまま描画される。')
      .addToggle((t) => t.setValue(this.plugin.settings.includeExcalidraw).onChange(async (v) => {
        this.plugin.settings.includeExcalidraw = v; await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName('ノート（.md）')
      .setDesc('ONにするとmdノートも候補に。![[ノート]] で本文を埋め込む。数が多くノイズになりやすいので既定OFF。')
      .addToggle((t) => t.setValue(this.plugin.settings.includeMd).onChange(async (v) => {
        this.plugin.settings.includeMd = v; await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName('Excalidrawのサムネを表示')
      .setDesc('図をその場で描画してサムネにします。ファイルは作りません（メモリ上のみ）。図が多いフォルダでは表示に少し時間がかかります。')
      .addToggle((t) => t.setValue(this.plugin.settings.excalidrawThumbnails).onChange(async (v) => {
        this.plugin.settings.excalidrawThumbnails = v; await this.plugin.saveSettings();
      }));

    // フォルダ（任意）
    new Setting(containerEl).setName('スコープ（任意）').setHeading();
    containerEl.createEl('p', {
      text: '空＝Vault全体（既定）。ここに入れると、そのフォルダ配下だけが対象になります。',
      cls: 'setting-item-description',
    });
    (this.plugin.settings.folders || []).forEach((folder, index) => {
      const s = new Setting(containerEl)
        .addText((text) => {
          text.setValue(folder).setPlaceholder('例：02_Configs/Extra').onChange(async (v) => {
            this.plugin.settings.folders[index] = v.trim(); await this.plugin.saveSettings();
          });
          text.inputEl.addClass('yosuke-ii-wide');
        })
        .addExtraButton((b) => b.setIcon('trash').setTooltip('削除').onClick(async () => {
          this.plugin.settings.folders.splice(index, 1); await this.plugin.saveSettings(); this.display();
        }));
      s.infoEl.remove();
    });
    new Setting(containerEl).addButton((b) => {
      b.setButtonText('＋ 絞り込むフォルダを追加').onClick(async () => {
        this.plugin.settings.folders.push(''); await this.plugin.saveSettings(); this.display();
      });
    });

    // 挿入
    new Setting(containerEl).setName('挿入').setHeading();
    new Setting(containerEl)
      .setName('挿入形式')
      .setDesc('トランスクルージョン ![[…]] は埋め込み表示。リンク [[…]] はリンクだけ。')
      .addDropdown((d) => {
        d.addOption('transclusion', 'トランスクルージョン ![[…]]');
        d.addOption('wikilink', 'リンク [[…]]');
        d.setValue(this.plugin.settings.insertFormat).onChange(async (v) => {
          this.plugin.settings.insertFormat = v; await this.plugin.saveSettings();
        });
      });
    new Setting(containerEl)
      .setName('既定の幅（px）')
      .setDesc('入れると ![[name|200]] のように幅つきで挿入。空なら幅なし。')
      .addText((t) => t.setValue(this.plugin.settings.defaultWidth).setPlaceholder('例：200').onChange(async (v) => {
        this.plugin.settings.defaultWidth = v.replace(/[^0-9]/g, ''); await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName('「最近使った」の保持数')
      .addText((t) => t.setValue(String(this.plugin.settings.recentLimit)).onChange(async (v) => {
        const n = parseInt(v, 10); this.plugin.settings.recentLimit = isNaN(n) ? 40 : n; await this.plugin.saveSettings();
      }));

    // 管理画面
    // 接頭辞（カテゴリ）：挿入ピッカーと管理画面で別々に持つ
    const prefixSection = (heading, modeKey, listKey, note) => {
      new Setting(containerEl).setName(heading).setHeading();
      new Setting(containerEl)
        .setName('接頭辞の出し方')
        .setDesc(`${note} 自動＝ファイル名の「接頭辞 - 内容」から集計。指定のみ＝下のリストにある接頭辞だけ。OFF＝カテゴリを出さない。`)
        .addDropdown((d) => {
          d.addOption('auto', '自動（全部）');
          d.addOption('whitelist', '指定の接頭辞のみ');
          d.addOption('off', 'OFF');
          d.setValue(this.plugin.settings[modeKey] || 'auto').onChange(async (v) => {
            this.plugin.settings[modeKey] = v; await this.plugin.saveSettings(); this.display();
          });
        });
      if ((this.plugin.settings[modeKey] || 'auto') === 'whitelist') {
        new Setting(containerEl)
          .setName('指定する接頭辞')
          .setDesc('1行に1つ書きます（Enterで改行）。ファイル名の「 - 」より前の部分と一致したものだけがカテゴリになります。')
          .addTextArea((t) => {
            t.setValue((this.plugin.settings[listKey] || []).join('\n'));
            t.setPlaceholder('icon\nlogo\nstick');
            t.inputEl.rows = 5;
            t.onChange(async (v) => {
              this.plugin.settings[listKey] = v.split(/[\n\/,、／]+/).map((x) => x.trim()).filter(Boolean);
              await this.plugin.saveSettings();
            });
          });
      }
    };
    prefixSection('挿入ピッカーの接頭辞', 'insertPrefixMode', 'insertPrefixWhitelist', '「画像を挿入する」のカテゴリ一覧に効きます。');
    prefixSection('管理画面の接頭辞', 'prefixMode', 'prefixWhitelist', '「画像を管理する」の上部チップに効きます。');

    new Setting(containerEl).setName('管理画面').setHeading();
    new Setting(containerEl)
      .setName('カードに参照数を表示')
      .setDesc('Markdown内のリンク・埋め込みから検出できた参照の数。0でも「使っていない」とは限りません。')
      .addToggle((t) => t.setValue(this.plugin.settings.showRefBadge).onChange(async (v) => {
        this.plugin.settings.showRefBadge = v; await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName('WebP変換の品質')
      .setDesc('0.1〜1.0。高いほど綺麗で大きい。既定 0.8。')
      .addSlider((s) => s.setLimits(0.1, 1, 0.05).setValue(Number(this.plugin.settings.webpQuality) || 0.8).setDynamicTooltip()
        .onChange(async (v) => { this.plugin.settings.webpQuality = v; await this.plugin.saveSettings(); }));
  }
}
