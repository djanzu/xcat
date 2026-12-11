/* xcat - X の分割画像を継ぎ目検出で連結して表示する content script */
(() => {
  "use strict";

  const DEFAULTS = {
    autoMerge: true,      // 判定できたら自動で連結表示にする
    minQuality: 0.35,     // 継ぎ目の一致度の下限(大きいほど厳しい / -1.0〜1.0)
    maxImages: 20,        // 連結対象にする最大枚数
    displayName: "large", // 表示に使う解像度 (small/medium/large/orig)
    cleanShareLink: true, // 共有リンクコピー時に不要なクエリを除去する
  };
  let settings = { ...DEFAULTS };

  function syncShareCleanFlag() {
    if (document.documentElement) {
      document.documentElement.dataset.xcatCleanShare = settings.cleanShareLink ? "1" : "0";
    }
  }

  const SAMPLES = 160;      // 継ぎ目を比較するサンプル点数
  const RAW_PENALTY = 250;  // 生の色差 1 あたりの減点の逆数
  const IDENTITY_BONUS = 0.05; // 元の並び順に与えるおまけ

  // ---------------------------------------------------------------- utils

  const log = (...a) => { if (window.__XCAT_DEBUG) console.log("[xcat]", ...a); };

  function mediaUrl(src, name) {
    try {
      const u = new URL(src, location.href);
      if (!/pbs\.twimg\.com\/media\//.test(u.href)) return null;
      // 末尾の :large 形式にも一応対応しておく
      u.pathname = u.pathname.replace(/:(thumb|small|medium|large|orig)$/, "");
      if (!u.searchParams.get("format")) u.searchParams.set("format", "jpg");
      u.searchParams.set("name", name);
      return u.toString();
    } catch { return null; }
  }

  function mediaKey(src) {
    try { return new URL(src, location.href).pathname; } catch { return src; }
  }

  function mediaExt(src) {
    try {
      const f = new URL(src, location.href).searchParams.get("format");
      return /^[a-z]{3,4}$/i.test(f || "") ? f.toLowerCase() : "jpg";
    } catch { return "jpg"; }
  }

  // X が付けているファイル名 (例: G1a2B3cXwAA_xyz.jpg) を復元する
  function mediaFileName(src, ext) {
    let base = "";
    try {
      base = new URL(src, location.href).pathname.split("/").pop() || "";
    } catch {}
    base = base.replace(/:(thumb|small|medium|large|orig)$/, "").replace(/\.[a-z]{3,4}$/i, "");
    if (!/^[\w-]{1,128}$/.test(base)) return null;
    return `${base}.${ext}`;
  }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.decoding = "async";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("load failed: " + url));
      img.src = url;
    });
  }

  function permutations(n) {
    if (n > 6) return [];
    const out = [];
    const arr = Array.from({ length: n }, (_, i) => i);
    const rec = (cur, rest) => {
      if (!rest.length) { out.push(cur); return; }
      for (let i = 0; i < rest.length; i++) {
        rec(cur.concat(rest[i]), rest.slice(0, i).concat(rest.slice(i + 1)));
      }
    };
    rec([], arr);
    return out;
  }

  // ------------------------------------------------------- 継ぎ目の検出

  // 画像の四辺の 1 ライン分を SAMPLES 点にサンプリングして取り出す。
  // 平均・標準偏差も一緒に持っておき、正規化相関(ZNCC)で比較する。
  function makeLine(values) {
    let mean = 0;
    for (let i = 0; i < values.length; i++) mean += values[i];
    mean /= values.length;
    let variance = 0;
    for (let i = 0; i < values.length; i++) {
      const d = values[i] - mean;
      variance += d * d;
    }
    variance /= values.length;
    return { v: values, mean, std: Math.sqrt(variance) };
  }

  function edgeProfiles(img) {
    const w = img.naturalWidth, h = img.naturalHeight;
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);

    const column = (x) => {
      const d = ctx.getImageData(x, 0, 1, h).data;
      const out = new Float32Array(SAMPLES * 3);
      for (let s = 0; s < SAMPLES; s++) {
        const y = Math.min(h - 1, Math.floor(((s + 0.5) / SAMPLES) * h));
        const i = y * 4;
        out[s * 3] = d[i]; out[s * 3 + 1] = d[i + 1]; out[s * 3 + 2] = d[i + 2];
      }
      return makeLine(out);
    };
    const row = (y) => {
      const d = ctx.getImageData(0, y, w, 1).data;
      const out = new Float32Array(SAMPLES * 3);
      for (let s = 0; s < SAMPLES; s++) {
        const x = Math.min(w - 1, Math.floor(((s + 0.5) / SAMPLES) * w));
        const i = x * 4;
        out[s * 3] = d[i]; out[s * 3 + 1] = d[i + 1]; out[s * 3 + 2] = d[i + 2];
      }
      return makeLine(out);
    };

    return {
      w, h,
      left: column(0), right: column(w - 1),
      top: row(0), bottom: row(h - 1),
    };
  }

  // 継ぎ目の一致度。1 に近いほど「1枚の絵が続いている」。
  // 分割画像は背景の明るさがコマごとに違うことがあるため、
  // 平均の差を無視できる正規化相関を主指標にし、生の色差は軽い減点として使う。
  function seamQuality(a, b) {
    let rawSum = 0, dot = 0;
    for (let i = 0; i < a.v.length; i++) {
      rawSum += Math.abs(a.v[i] - b.v[i]);
      dot += (a.v[i] - a.mean) * (b.v[i] - b.mean);
    }
    const raw = rawSum / a.v.length;

    // 両側とも単色に近い場合は相関が取れないので、色が合っているかで判断する
    if (a.std < 3 && b.std < 3) return raw < 8 ? 0.9 : -1;
    if (a.std < 1e-3 || b.std < 1e-3) return -1;

    const zncc = dot / (a.v.length * a.std * b.std);
    return zncc - raw / RAW_PENALTY;
  }

  function scoreLayout(profiles, order, cols, rows) {
    let worst = Infinity;
    const at = (r, c) => profiles[order[r * cols + c]];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (c + 1 < cols) {
          worst = Math.min(worst, seamQuality(at(r, c).right, at(r, c + 1).left));
        }
        if (r + 1 < rows) {
          worst = Math.min(worst, seamQuality(at(r, c).bottom, at(r + 1, c).top));
        }
      }
    }
    return worst;
  }

  // 枝刈り付きバックトラッキング探索 (7枚以上または順不同配置の高速解決)
  function solveLayoutBacktrack(cols, rows, n, seamH, seamV, need, currentBestQuality, maxSteps = 5000) {
    const grid = new Int32Array(n).fill(-1);
    const used = new Uint8Array(n);
    let steps = 0;
    let bestOrder = null;
    let bestQuality = currentBestQuality;

    function dfs(pos, currentWorst) {
      if (++steps > maxSteps) return;
      if (pos === n) {
        if (currentWorst > bestQuality) {
          bestQuality = currentWorst;
          bestOrder = Array.from(grid);
        }
        return;
      }

      const r = Math.floor(pos / cols);
      const c = pos % cols;

      for (let i = 0; i < n; i++) {
        if (used[i]) continue;

        let worst = currentWorst;
        if (c > 0) {
          const left = grid[pos - 1];
          const q = seamH[left][i];
          if (q < need) continue;
          if (q < worst) worst = q;
        }
        if (r > 0) {
          const top = grid[pos - cols];
          const q = seamV[top][i];
          if (q < need) continue;
          if (q < worst) worst = q;
        }

        if (worst <= bestQuality) continue;

        grid[pos] = i;
        used[i] = 1;
        dfs(pos + 1, worst);
        used[i] = 0;
        grid[pos] = -1;
        if (bestQuality >= 0.85) break;
      }
    }

    dfs(0, Infinity);
    return { order: bestOrder, quality: bestQuality };
  }

  // 連結できる並べ方を探す。見つからなければ null。
  function detectLayout(profiles) {
    const n = profiles.length;
    const sameW = profiles.every(p => Math.abs(p.w - profiles[0].w) <= 2);
    const sameH = profiles.every(p => Math.abs(p.h - profiles[0].h) <= 2);

    const layouts = [];
    for (let cols = 1; cols <= n; cols++) {
      if (n % cols) continue;
      const rows = n / cols;
      if (cols === 1 && rows === 1) continue;
      if (rows > 1 && !sameW) continue;   // 縦に積むには幅が揃っている必要がある
      if (cols > 1 && !sameH) continue;   // 横に並べるには高さが揃っている必要がある
      layouts.push({ cols, rows });
    }
    if (!layouts.length) return null;

    // 2枚だけのときは継ぎ目が1本しかなく誤判定しやすいので厳しめにする
    const need = settings.minQuality + (n === 2 ? 0.1 : 0);

    // 継ぎ目の事前計算テーブル (高速化と枝刈り用)
    const seamH = Array.from({ length: n }, () => new Float32Array(n));
    const seamV = Array.from({ length: n }, () => new Float32Array(n));
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (i !== j) {
          seamH[i][j] = seamQuality(profiles[i].right, profiles[j].left);
          seamV[i][j] = seamQuality(profiles[i].bottom, profiles[j].top);
        }
      }
    }

    const scoreOrder = (order, cols, rows) => {
      let worst = Infinity;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c;
          if (c + 1 < cols) {
            worst = Math.min(worst, seamH[order[idx]][order[idx + 1]]);
          }
          if (r + 1 < rows) {
            worst = Math.min(worst, seamV[order[idx]][order[idx + cols]]);
          }
        }
      }
      return worst;
    };

    let best = null;

    if (n <= 6) {
      // 6枚以下は従来の全順列探索
      const perms = permutations(n);
      for (const { cols, rows } of layouts) {
        for (const order of perms) {
          const quality = scoreOrder(order, cols, rows);
          // 投稿された順番どおりであることが多いので、同点なら元の順を優先する
          const isIdentity = order.every((v, i) => v === i);
          const weighted = quality + (isIdentity ? IDENTITY_BONUS : 0);
          if (!best || weighted > best.weighted) {
            best = { cols, rows, order, quality, weighted };
          }
        }
      }
    } else {
      // 7枚〜20枚: よくある並び順パターンを優先し、必要なら枝刈りバックトラッキングで解く
      for (const { cols, rows } of layouts) {
        const candidates = [];
        // 1. 投稿順 (左→右, 上→下)
        candidates.push(Array.from({ length: n }, (_, i) => i));
        // 2. 完全逆順
        candidates.push(Array.from({ length: n }, (_, i) => n - 1 - i));
        // 3. 各行右→左 (漫画順)
        if (cols > 1) {
          const rtl = [];
          for (let r = 0; r < rows; r++) {
            for (let c = cols - 1; c >= 0; c--) rtl.push(r * cols + c);
          }
          candidates.push(rtl);
        }
        // 4. 列優先 (上→下, 左→右)
        if (cols > 1 && rows > 1) {
          const colMajor = [];
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) colMajor.push(c * rows + r);
          }
          candidates.push(colMajor);
        }

        for (const order of candidates) {
          const quality = scoreOrder(order, cols, rows);
          const isIdentity = order.every((v, i) => v === i);
          const weighted = quality + (isIdentity ? IDENTITY_BONUS : 0);
          if (!best || weighted > best.weighted) {
            best = { cols, rows, order, quality, weighted };
          }
        }

        // 一般的なパターンで十分な品質(0.7以上)が見つからなかった場合、枝刈りバックトラッキングを試す
        if (!best || best.quality < 0.7) {
          const found = solveLayoutBacktrack(cols, rows, n, seamH, seamV, need, best ? best.quality : -Infinity);
          if (found && found.order) {
            const isIdentity = found.order.every((v, i) => v === i);
            const weighted = found.quality + (isIdentity ? IDENTITY_BONUS : 0);
            if (!best || weighted > best.weighted) {
              best = { cols, rows, order: found.order, quality: found.quality, weighted };
            }
          }
        }
      }
    }

    log("best layout", best);
    if (!best || best.quality < need) return null;
    return best;
  }

  // ------------------------------------------------------------- 描画

  function buildGrid(urls, order, cols, rows, className) {
    const grid = document.createElement("div");
    grid.className = className;
    grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    grid.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
    for (const idx of order) {
      const img = document.createElement("img");
      img.src = urls[idx];
      img.loading = "lazy";
      img.draggable = false;
      grid.appendChild(img);
    }
    return grid;
  }

  // アスペクト比を保ったまま、高さの上限に収まる幅を指定する
  function sizeGrid(grid, state, maxHeight, maxWidth) {
    const ar = (state.cols * state.w) / (state.rows * state.h);
    grid.style.aspectRatio = `${state.cols * state.w} / ${state.rows * state.h}`;
    grid.style.width = `min(${maxWidth}, calc(${maxHeight} * ${ar.toFixed(6)}))`;
  }

  async function composite(srcs, order, cols, rows) {
    const imgs = await Promise.all(order.map(i => loadImage(mediaUrl(srcs[i], "orig"))));
    const w = imgs[0].naturalWidth, h = imgs[0].naturalHeight;
    const cv = document.createElement("canvas");
    cv.width = w * cols; cv.height = h * rows;
    const ctx = cv.getContext("2d");
    imgs.forEach((img, i) => {
      ctx.drawImage(img, (i % cols) * w, Math.floor(i / cols) * h, w, h);
    });
    return cv;
  }

  function openLightbox(state) {
    const overlay = document.createElement("div");
    overlay.className = "xcat-lightbox";
    const inner = document.createElement("div");
    inner.className = "xcat-lightbox-inner";
    const grid = buildGrid(
      state.srcs.map(s => mediaUrl(s, "orig")), state.order, state.cols, state.rows, "xcat-grid xcat-grid-full"
    );
    sizeGrid(grid, state, "92vh", "96vw");
    inner.appendChild(grid);
    overlay.appendChild(inner);

    const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    overlay.addEventListener("click", close);
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(overlay);
  }

  function saveBlob(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // 元のファイルをそのまま落とす。pbs.twimg.com は CORS を許可している。
  async function fetchBlob(url) {
    const res = await fetch(url, { credentials: "omit" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.blob();
  }

  // fetch が塞がれている場合の保険。canvas 経由なので JPEG で書き出す。
  async function reencodeBlob(url) {
    const img = await loadImage(url);
    const cv = document.createElement("canvas");
    cv.width = img.naturalWidth; cv.height = img.naturalHeight;
    cv.getContext("2d").drawImage(img, 0, 0);
    return new Promise(res => cv.toBlob(res, "image/jpeg", 0.95));
  }

  // 投稿に付いている画像を、投稿順のまま1枚ずつ原寸で保存する
  async function downloadAll(state, btn) {
    const label = btn.textContent;
    const n = state.srcs.length;
    btn.disabled = true;
    try {
      for (let i = 0; i < n; i++) {
        btn.textContent = `保存中… ${i + 1}/${n}`;
        const url = mediaUrl(state.srcs[i], "orig");
        let blob, ext = mediaExt(url);
        try {
          blob = await fetchBlob(url);
        } catch (e) {
          log("fetch failed, falling back to canvas", url, e);
          blob = await reencodeBlob(url);
          ext = "jpg";
        }
        if (!blob) throw new Error("blob 化に失敗しました");
        saveBlob(blob, mediaFileName(url, ext) || `xcat-${state.statusId || "image"}-${i + 1}.${ext}`);
        // 連続ダウンロードがブロックされないよう少し間を空ける
        if (i + 1 < n) await sleep(250);
      }
    } catch (e) {
      console.warn("[xcat] 画像の保存に失敗しました", e);
      btn.textContent = "保存できません";
      setTimeout(() => { btn.textContent = label; btn.disabled = false; }, 2000);
      return;
    }
    btn.textContent = label;
    btn.disabled = false;
  }

  async function download(state, btn) {
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = "保存中…";
    try {
      const cv = await composite(state.srcs, state.order, state.cols, state.rows);
      const blob = await new Promise(res => cv.toBlob(res, "image/jpeg", 0.95));
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `xcat-${state.statusId || "image"}.jpg`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch (e) {
      console.warn("[xcat] 保存に失敗しました", e);
      btn.textContent = "保存できません";
      setTimeout(() => { btn.textContent = label; }, 2000);
      return;
    } finally {
      btn.disabled = false;
    }
    btn.textContent = label;
  }

  function render(state) {
    const root = document.createElement("div");
    root.className = "xcat-root";

    const bar = document.createElement("div");
    bar.className = "xcat-bar";
    const dlAllBtn = document.createElement("button");
    dlAllBtn.type = "button";
    dlAllBtn.className = "xcat-btn";
    dlAllBtn.textContent = state.srcs.length === 1
      ? "画像を保存"
      : `画像をすべて保存（${state.srcs.length}枚）`;
    dlAllBtn.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation(); downloadAll(state, dlAllBtn);
    });

    // 連結できなかった投稿には、ダウンロードのボタンだけを出す
    if (!state.cols) {
      bar.append(dlAllBtn);
      root.append(bar);
      state.root = root;
      state.block.after(root);
      return root;
    }

    const view = document.createElement("div");
    view.className = "xcat-view";
    const grid = buildGrid(state.srcs.map(s => mediaUrl(s, settings.displayName)), state.order, state.cols, state.rows, "xcat-grid");
    sizeGrid(grid, state, "80vh", "100%");
    grid.title = "クリックで原寸表示";
    grid.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); openLightbox(state); });
    view.appendChild(grid);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "xcat-btn";
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "xcat-btn";
    saveBtn.textContent = "連結画像を保存";
    saveBtn.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); download(state, saveBtn); });

    const apply = (merged) => {
      state.merged = merged;
      state.block.classList.toggle("xcat-hidden", merged);
      view.style.display = merged ? "" : "none";
      saveBtn.style.display = merged ? "" : "none";
      toggle.textContent = merged
        ? `元の表示に戻す（${state.cols}×${state.rows} を連結中）`
        : `${state.cols}×${state.rows} に連結して表示`;
    };
    toggle.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      apply(!state.merged);
    });

    bar.append(toggle, saveBtn, dlAllBtn);
    root.append(view, bar);
    state.root = root;
    state.block.after(root);
    apply(settings.autoMerge);
    return root;
  }

  // ------------------------------------------------------- 走査と組み立て

  const handled = new WeakMap(); // container -> state

  function commonAncestor(nodes) {
    let node = nodes[0];
    while (node && node !== document.body) {
      if (nodes.every(n => node.contains(n))) return node;
      node = node.parentElement;
    }
    return null;
  }

  // <a> タグに対応する <img> 要素を探す。
  // 4枚までのグリッド表示では <a> の内側に <img> があるが、
  // 5枚以上のカルーセル表示では <a> は前面の透明オーバーレイリンクになり、
  // <img> は兄弟要素または共通の親セル内に置かれる。
  function findMediaImg(a) {
    let img = a.querySelector('img[src*="pbs.twimg.com/media/"]');
    if (img) return img;

    let p = a.parentElement;
    for (let depth = 0; depth < 3 && p && p !== document.body; depth++) {
      if (p.querySelectorAll('a[href*="/photo/"]').length > 1) break;
      img = p.querySelector('img[src*="pbs.twimg.com/media/"]');
      if (img) return img;
      p = p.parentElement;
    }
    return null;
  }

  // メディアは「高さを確保するだけの入れ物」に包まれているので、
  // 画像しか含まない一番外側の要素まで遡る。ここを隠さないと空白が残る。
  function mediaBlock(container, anchorCount) {
    let node = container;
    for (let i = 0; i < 8; i++) {
      const p = node.parentElement;
      if (!p || p === document.body) break;
      if (p.querySelector('[data-testid="tweetText"]')) break;   // 本文テキストを含み始めた
      if (p.querySelector('[data-testid="like"]')) break;        // アクションバーを含み始めた
      if (p.innerText && p.innerText.trim()) break;              // 本文やボタンを含み始めた
      const hrefs = new Set([...p.querySelectorAll('a[href*="/photo/"]')].map(a => a.getAttribute("href")));
      if (hrefs.size !== anchorCount) break;  // 別の投稿の画像まで含み始めた
      if (p.querySelector("video")) break;
      node = p;
    }
    return node;
  }

  const hostIds = new WeakMap();
  let nextHostId = 1;
  function getHostId(node) {
    let id = hostIds.get(node);
    if (!id) { id = nextHostId++; hostIds.set(node, id); }
    return id;
  }

  function collectGroups() {
    const groups = new Map();
    for (const a of document.querySelectorAll('a[href*="/photo/"]')) {
      if (a.closest(".xcat-root")) continue;
      const img = findMediaImg(a);
      if (!img) continue;
      const m = a.getAttribute("href").match(/^(.*\/status\/(\d+))\/photo\/\d+/);
      if (!m) continue;

      // 画面内に同じツイートが複数表示される場合（リツイート、引用、スレッド等）に
      // アンカーが混ざらないよう、直近の article またはカルーセルコンテナごとにグループを分離
      const host = a.closest("article") || a.closest('[data-testid="tweet"]') || a.closest(".group\\/carousel") || document.body;
      const key = `${m[1]}@${getHostId(host)}`;

      if (!groups.has(key)) groups.set(key, { statusId: m[2], anchors: [], imgs: [] });
      const g = groups.get(key);
      if (g.imgs.some(i => mediaKey(i.src) === mediaKey(img.src))) continue; // 重複(仮想スクロール等)
      g.anchors.push(a); g.imgs.push(img);
    }
    return groups;
  }

  async function processGroup(key, group) {
    const { anchors, imgs, statusId } = group;
    if (anchors.length < 1 || anchors.length > settings.maxImages) return;

    const container = commonAncestor(anchors);
    if (!container) return;
    // 本文まで含んでしまう場合は構造が想定外なので触らない
    if (container.querySelector('[data-testid="tweetText"]')) return;

    const prev = handled.get(container);
    if (prev && prev.root && prev.root.isConnected) {
      if (prev.srcs && prev.srcs.length === imgs.length) {
        // Xの再描画で表示が戻ってしまった場合だけ当て直す
        if (prev.cols) prev.block.classList.toggle("xcat-hidden", prev.merged);
        return;
      }
      // 枚数が増加した場合（カルーセルの遅延読み込み等）は古い表示を破棄して再実行
      prev.root.remove();
    }
    if (prev && prev.pending) return;
    handled.set(container, { pending: true });

    // 画面から遠いものは後回し(スクロール時に再走査される)
    const rect = container.getBoundingClientRect();
    if (rect.bottom < -window.innerHeight * 2 || rect.top > window.innerHeight * 3) {
      handled.delete(container);
      return;
    }

    const srcs = imgs.map(i => i.src);
    if (srcs.some(s => !mediaUrl(s, "small"))) { handled.delete(container); return; }

    try {
      // 1枚なら連結のしようがないので、画像を読み込まずに保存ボタンだけ出す
      const profiles = srcs.length < 2
        ? null
        : (await Promise.all(srcs.map(s => loadImage(mediaUrl(s, "small"))))).map(edgeProfiles);
      const layout = profiles ? detectLayout(profiles) : null;

      if (!container.isConnected) { handled.delete(container); return; }
      const state = {
        container, block: mediaBlock(container, anchors.length), srcs, statusId,
        w: profiles ? profiles[0].w : 0, h: profiles ? profiles[0].h : 0,
        merged: false,
      };
      if (layout) {
        state.order = layout.order;
        state.cols = layout.cols;
        state.rows = layout.rows;
      }
      handled.set(container, state);
      render(state);
      log(layout ? "merged" : "download only", key,
        layout ? `${layout.cols}x${layout.rows} quality ${layout.quality.toFixed(3)}` : "");
    } catch (e) {
      log("failed", key, e);
      handled.delete(container);
    }
  }

  let scanTimer = null;
  function scan() {
    for (const [key, group] of collectGroups()) processGroup(key, group);
  }
  function scheduleScan(delay = 250) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      (window.requestIdleCallback || requestAnimationFrame)(scan);
    }, delay);
  }

  function start() {
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "childList" && r.target.closest && r.target.closest(".xcat-root")) continue;
        scheduleScan();
        return;
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("scroll", () => scheduleScan(400), { passive: true });
    scheduleScan(0);
  }

  if (window.__XCAT_DEBUG) {
    // 検証用。判定だけを外から呼べるようにしておく
    window.__xcat = {
      settings,
      async detect(urls) {
        const profiles = (await Promise.all(urls.map(loadImage))).map(edgeProfiles);
        return detectLayout(profiles);
      },
    };
  }

  const store = globalThis.chrome?.storage;
  if (store?.sync) {
    store.sync.get(DEFAULTS, (stored) => {
      settings = { ...DEFAULTS, ...stored };
      syncShareCleanFlag();
      start();
    });
    store.onChanged.addListener((changes, area) => {
      if (area !== "sync") return;
      for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
      syncShareCleanFlag();
    });
  } else {
    syncShareCleanFlag();
    start();
  }
})();
