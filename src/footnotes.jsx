/**
 * Obsidian 式脚注的「编辑器侧交互」。
 *
 * ── 落盘格式（完全交给 Milkdown 的 gfm preset）──────────────────
 *   Markdown 里写 Obsidian 标准脚注：
 *       这是一段带脚注的文字[^1]，还有命名脚注[^note]。
 *
 *       [^1]: 第一个脚注的内容。
 *       [^note]: 第二个脚注，支持**加粗**。
 *   remark-gfm 会解析成 mdast footnoteReference / footnoteDefinition，
 *   gfm preset 又注册了对应节点，双向往返无损 —— 本模块**不碰解析/序列化**。
 *
 * ── 这里补的是什么 ────────────────────────────────────────────
 *   1. 显示渲染：正文上标用 CSS 伪元素加方括号显示 [1]，文末定义序号只显示
 *      裸 `1`（配对语法 [^1]: 里的方括号和 ^ 不出现在界面）。DOM 文本本就是裸
 *      `1`，getMarkdown() 读 ProseMirror doc，落盘字节不变。
 *   2. 悬停预览：mouseover 委托到 sup，克隆对应 definition 的 dd 内容到浮层。
 *   3. 点击跳转：引用 → 定义；定义的 dt → 第一个引用。跳转后闪一下高亮。
 *
 * ── 为什么是 DOM 委托而不是 ProseMirror 插件 ──────────────────
 *   脚注节点是 Crepe(gfm) 自带的 atom（contenteditable=false），schema/remark
 *   都已经各就各位，再插一层插件只会踩 STATUS.md 里记的时序坑。交互读的是
 *   已经渲染好的 DOM 属性（data-type / data-label），用委托最轻、最稳。
 *
 * ── 两个必须绕开的坑 ─────────────────────────────────────────
 *   · 浮层/highlight 都挂 **body**、fixed 定位：不受编辑器 overflow/contain
 *     祖先裁剪；也不要把 class 加到节点上 —— 点 atom 会触发 PM 重建 DOM，
 *     手加的 class/属性会随节点一起被丢掉（实测）。
 *   · highlight 每帧**按 label 重新查节点**：smooth 滚动期间节点位置在变、
 *     且可能被 PM 换掉，跟着实时 rect 走才不会飘。
 *
 * ── 生命周期 ─────────────────────────────────────────────────
 *   监听器挂 root、浮层挂 body，卸载时全部显式回收，不留全局垃圾。
 */
const REF = 'sup[data-type="footnote_reference"]';
import { $prose } from "@milkdown/kit/utils";
import { Plugin } from "@milkdown/kit/prose/state";

const DEF = 'dl[data-type="footnote_definition"]';
const FLASH_MS = 1300;

/**
 * 修复脚注之间的上下光标导航。
 *
 * 定义节点渲染成 <dl><dt>1</dt><dd>1</dd></dl>，但 schema 的 contentElement 是 dd —— 
 * dt 里的 label 文本在 DOM 里可编辑、却没有对应的 ProseMirror 位置。
 * 按 ↑/↓ 时浏览器把光标塞进 dt，PM 映射不到位置 → 光标直接跳到文末（实测：
 * 从第二条定义按 ↑ 在 pos44↔pos55 之间来回跳，永远到不了第一条）。
 *
 * 给 dt 加 contenteditable=false 后，浏览器跳过它，↑/↓ 在 dd 内容之间正常走。
 * 必须随每次 doc 更新重新打：PM 重建定义节点时手加的属性会丢。
 */
export const footnoteNavPlugin = $prose(() => new Plugin({
  view(view) {
    const mark = () => {
      view.dom.querySelectorAll(`${DEF} > dt`).forEach((dt) => {
        if (dt.getAttribute("contenteditable") !== "false") {
          dt.setAttribute("contenteditable", "false");
        }
      });
    };
    mark();
    return { update: mark };
  },
}));

/** 在 root 内按 data-label 找节点（遍历而非属性选择器，避开 label 里的引号/特殊字符）。 */
const byLabel = (root, selector, label) =>
  [...root.querySelectorAll(selector)].find((el) => el.dataset.label === label) || null;

export function installFootnotes(root, getView) {
  if (!root) return () => {};

  const tip = document.createElement("div");
  tip.className = "mk-fn-tip";
  tip.hidden = true;
  document.body.appendChild(tip);

  const halo = document.createElement("div");
  halo.className = "mk-fn-halo";
  halo.hidden = true;
  document.body.appendChild(halo);

  let hideTimer = null;
  let raf = null;

  const hideTip = () => {
    clearTimeout(hideTimer);
    tip.hidden = true;
  };

  const showTip = (sup) => {
    const label = sup.dataset.label ?? "";
    const def = byLabel(root, DEF, label);
    const dd = def?.querySelector("dd");
    if (!dd) { hideTip(); return; }

    tip.replaceChildren(...[...dd.childNodes].map((n) => n.cloneNode(true)));
    tip.hidden = false;

    const r = sup.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 水平夹在视口内；垂直优先放下方，下方不够翻到上方
    const left = Math.min(Math.max(8, r.left), Math.max(8, vw - tw - 8));
    const below = r.bottom + 8;
    const top = below + th <= vh - 8 ? below : Math.max(8, r.top - th - 8);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  };

  /** 在目标周围画一圈淡入淡出的光晕：每帧按 label 重新定位，跟随滚动/PM 重建。 */
  const flash = (selector, label) => {
    cancelAnimationFrame(raf);
    const started = performance.now();
    halo.hidden = false;
    halo.classList.remove("mk-fn-halo-on");
    void halo.offsetWidth;              // 强制回流，连点同一个也重播动画
    halo.classList.add("mk-fn-halo-on");

    const step = (now) => {
      const el = byLabel(root, selector, label);
      if (!el || now - started > FLASH_MS) {
        halo.hidden = true;
        halo.classList.remove("mk-fn-halo-on");
        return;
      }
      const r = el.getBoundingClientRect();
      const pad = 4;
      halo.style.left = `${Math.round(r.left - pad)}px`;
      halo.style.top = `${Math.round(r.top - pad)}px`;
      halo.style.width = `${Math.round(r.width + pad * 2)}px`;
      halo.style.height = `${Math.round(r.height + pad * 2)}px`;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  };

  const jump = (selector, label) => {
    hideTip();
    const target = byLabel(root, selector, label);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    flash(selector, label);
  };

  const onOver = (e) => {
    const sup = e.target instanceof Element ? e.target.closest(REF) : null;
    if (!sup || !root.contains(sup)) return;
    clearTimeout(hideTimer);
    showTip(sup);
  };

  const onOut = (e) => {
    const sup = e.target instanceof Element ? e.target.closest(REF) : null;
    if (!sup) return;
    hideTimer = setTimeout(hideTip, 120);   // 相邻原子节点间移动时避免闪一下
  };

  const onClick = (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;

    const ref = el.closest(REF);
    if (ref && root.contains(ref)) {
      e.preventDefault();
      e.stopPropagation();
      jump(DEF, ref.dataset.label ?? "");
      return;
    }

    /* 定义左侧的 dt（写着 label）：**不再**当跳转热区。
       中文 label 时 dt 有 21px 宽，点定义行很容易命中它 —— 一旦 preventDefault
       跳回引用，浏览器就把 caret 落到定义段落 offset 0（行首），正是用户报的
       「点定义行光标跳到行首」。现在让点击走默认行为，caret 落在定义内容里。
       从引用跳定义仍保留（sup 点击），反向跳转可由下次再点同一 dt 之外的地方编辑。 */
  };

  /* 脚注相关段落的点击定位失效：
     · 正文段落以 footnote_reference 原子结尾时（sup 后面跟着 PM 的
       separator/trailingBreak），浏览器 mousedown 把 caret 一律放在文本开头；
     · 定义段落（dd > p）在打包版 WKWebView 上同样会把 caret 落到行首（中文 label
       让 dt 更宽、布局不同，更容易踩到）。
     两种情况下 caretRangeFromPoint / posAtCoords 给的都是正确位置，但浏览器落下的
     DOM selection 是错的。这里在 mousedown 阶段用 posAtCoords 算出正确位置接管选区。
     普通段落、带修饰键的选区操作、dt/sup 的跳转点击都不碰，交回默认行为。 */
  const onDown = (e) => {
    if (e.button !== 0 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || !getView) return;
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    // 点在脚注引用上是要跳转，不接管
    if (el.closest(REF)) return;
    // dt 不在 p 内，点它时改用所在定义的 dd > p 作为判定段落
    const dt = el.closest(`${DEF} dt`);
    const p = dt ? dt.closest(DEF)?.querySelector("dd p") : el.closest("p");
    if (!p || !root.contains(p)) return;

    // 命中两类候选段落之一才接管：
    //  ① 定义段落 dd > p
    //  ② 正文段落，且跳过 separator/trailingBreak 后末元素是脚注原子
    const inDef = !!p.closest(DEF);
    let trailingRef = false;
    if (!inDef) {
      const kids = [...p.children].filter((c) =>
        !c.classList.contains("ProseMirror-separator") &&
        !c.classList.contains("ProseMirror-trailingBreak"));
      const last = kids[kids.length - 1];
      trailingRef = !!last && last.getAttribute("data-type") === "footnote_reference";
    }
    if (!inDef && !trailingRef) return;

    const view = getView();
    let targetPos;
    if (dt) {
      /* 点在 dt 上：posAtCoords 会命中相邻空白段落，posAtDOM 拿到的是 PM 重建前的
         旧 DOM 节点也会出错。改成按 label 在 doc 里找定义节点，取它内部第一个
         paragraph 的起始内容位置。 */
      const def = dt.closest(DEF);
      const label = def?.dataset.label ?? "";
      let found = false;
      view?.state.doc.descendants((node, pos) => {
        if (found || node.type.name !== "footnote_definition") return;
        if (String(node.attrs?.label ?? "") !== label) return;
        node.forEach((child, offset) => {
          if (!found && child.type.name === "paragraph") {
            targetPos = pos + 1 + offset + 1;  // 进入 definition → 进入 paragraph 内容
            found = true;
          }
        });
      });
    } else {
      const pos = view?.posAtCoords({ left: e.clientX, top: e.clientY });
      if (!pos || pos.inside == null) return;
      targetPos = pos.pos;
    }
    if (targetPos == null) return;
    /* 不能在这里直接 setSelection：PM 自己的 mousedown 监听随后会按浏览器的
       （错误的）DOM selection 再 dispatch 一次，把我们的位置覆盖掉（实测
       dispatch from=15 → from=7）。推迟到本轮事件结束后再设，盖在 PM 之后。 */
    setTimeout(() => {
      const v = getView?.();
      if (!v || v !== view) return;
      const { state } = v;
      const Sel = state.selection.constructor;
      v.dispatch(state.tr.setSelection(Sel.near(state.doc.resolve(targetPos))));
    }, 0);
  };

  const onScroll = () => hideTip();

  root.addEventListener("mouseover", onOver);
  root.addEventListener("mouseout", onOut);
  root.addEventListener("click", onClick, true);
  document.addEventListener("mousedown", onDown, true);
  const scroller = root.closest(".editor-scroll");
  scroller?.addEventListener("scroll", onScroll, { passive: true });

  return () => {
    clearTimeout(hideTimer);
    cancelAnimationFrame(raf);
    root.removeEventListener("mouseover", onOver);
    root.removeEventListener("mouseout", onOut);
    root.removeEventListener("click", onClick, true);
    document.removeEventListener("mousedown", onDown, true);
    scroller?.removeEventListener("scroll", onScroll);
    tip.remove();
    halo.remove();
  };
}
