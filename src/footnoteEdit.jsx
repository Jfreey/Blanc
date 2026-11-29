/**
 * 脚注的「写入侧」：输入 [^n] 弹输入框写内容，确认后生成到文末；斜线菜单同款。
 *
 * ── 为什么不用 input rule ─────────────────────────────────────
 *   $inputRule 只在 ProseMirror 收到 textInput 时逐字符匹配：
 *     · Input.insertText 一次塞整段（批量输入 / 中文输入法提交）时**完全不触发**；
 *     · 敲 `]` 后紧跟标点时，正则的 `$` 锚点也匹配不上。
 *   实测两种都漏。改用 **appendTransaction**：任何 doc 变化都会过一遍，
 *   从 ReplaceStep 的插入文本里找 `[^n]`，覆盖逐字符 / 批量 / 输入法 / 粘贴。
 *
 * ── 流程 ─────────────────────────────────────────────────────
 *   1. appendTransaction 找到新插入的 `[^n]` → 换成 footnote_reference 原子节点，
 *      并让输入框在光标处弹出、自动聚焦。
 *   2. 输入框回车 / 确定 → 文末插入 footnote_definition（内容 = 输入值）。
 *   3. Esc / 取消 → 把原子节点还原成裸文本 `[^n]`，等于没发生过。
 *
 * ── 落盘 ─────────────────────────────────────────────────────
 *   reference / definition 都是 gfm preset 的节点，toMarkdown 已注册，
 *   落盘就是 Obsidian 的 [^1] / [^1]: —— 本模块只调 schema.type(ctx).create()。
 */
import { commandsCtx, editorViewCtx } from "@milkdown/kit/core";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { ReplaceStep } from "@milkdown/kit/prose/transform";
import {
  paragraphSchema,
  clearTextInCurrentBlockCommand,
} from "@milkdown/kit/preset/commonmark";
import {
  footnoteReferenceSchema,
  footnoteDefinitionSchema,
} from "@milkdown/kit/preset/gfm";
import { $command, $prose } from "@milkdown/kit/utils";

const FN_KEY = new PluginKey("BLANC_FOOTNOTE_DETECT");
const RE = /\[\^([^\]\s]+)\]/g;
/** 取消时把原子还原成裸文本的标记：appendTransaction 见到它就跳过，避免立刻重开 */
const SKIP_DETECT = "blancFootnoteSkipDetect";

/** 插件把「打开输入框」的能力挂这里，供斜线菜单命令复用。 */
let openInputSink = null;

/** 下一个可用的数字 label（跳过已占用的）。 */
function nextNumericLabel(state) {
  let max = 0;
  state.doc.descendants((node) => {
    if (node.type.name !== "footnote_reference" && node.type.name !== "footnote_definition") return;
    const label = String(node.attrs?.label ?? "");
    if (/^\d+$/.test(label)) max = Math.max(max, Number(label));
  });
  return String(max + 1);
}

/** 在文末插入 `[^label]: value`（一次事务）。 */
function insertDefinition(ctx, view, label, value) {
  const { state } = view;
  const defType = footnoteDefinitionSchema.type(ctx);
  const paraType = paragraphSchema.type(ctx);
  if (!defType || !paraType) return;
  const text = String(value || "");
  const para = text ? paraType.create(null, state.schema.text(text)) : paraType.create();
  const node = defType.create({ label }, para);
  view.dispatch(state.tr.insert(state.doc.content.size, node).scrollIntoView());
}

/** 把原子节点还原成裸文本（取消时用）。 */
function revertRef(view, pos, label) {
  const { state } = view;
  const node = state.doc.nodeAt(pos);
  if (!node || node.type.name !== "footnote_reference") return;
  view.dispatch(
    state.tr
      .replaceWith(pos, pos + node.nodeSize, state.schema.text(`[^${label}]`))
      .setMeta(SKIP_DETECT, true)
  );
}

/** 从一次事务的 ReplaceStep 里收集新增的 `[^n]`（返回文档坐标）。 */
function collectFromTr(tr) {
  if (!tr.docChanged) return [];
  const out = [];
  tr.steps.forEach((step, i) => {
    if (!(step instanceof ReplaceStep)) return;
    const inserted = [];
    step.slice.content.forEach((n) => inserted.push(n.textContent));
    const text = inserted.join("");
    if (!text.includes("[^")) return;
    // 把 step 内的偏移映射到最终文档坐标
    const map = tr.mapping.slice(i + 1);
    RE.lastIndex = 0;
    let m;
    while ((m = RE.exec(text))) {
      out.push({
        label: m[1],
        from: map.map(step.from + m.index, -1),
        length: m[0].length,
      });
    }
  });
  return out;
}

/**
 * 逐字符输入检测：敲完 `]` 那一刻，文档里光标前的文本刚好以 `[^n]` 结尾。
 * appendTransaction 的 ReplaceStep 只能看到「本次插入的片段」—— 逐字敲时
 * 每次只有 1 个字符，`[^1]` 从不同时出现在一个 step 里，所以必须回看光标前。
 */
function collectAtCursor(state) {
  const { selection } = state;
  if (!selection.empty) return [];
  const pos = selection.from;
  let $from;
  try { $from = state.doc.resolve(pos); } catch { return []; }
  if (!$from.parent.isTextblock) return [];
  const text = $from.parent.textBetween(0, $from.parentOffset, undefined, "");
  const m = /\[\^([^\]\s]+)\]$/.exec(text);
  if (!m) return [];
  // remark 转义出来的 `\[^1]` 是普通文本，不能当脚注
  if (m.index > 0 && text[m.index - 1] === "\\") return [];
  // `[` 到光标之间全是纯文本，所以 from = 光标位置 - 匹配长度
  return [{ label: m[1], from: pos - m[0].length, length: m[0].length }];
}

/**
 * 检测插件：任何 doc 变化后跑一遍，把新增的 `[^n]` 变成引用原子节点并弹输入框。
 */
export const footnoteDetectPlugin = $prose((ctx) => {
  let view = null;
  let box = null;
  let input = null;
  let pending = null; // { label, pos }

  const makeBox = () => {
    if (box) return;
    box = document.createElement("div");
    box.className = "mk-fn-input";
    box.innerHTML =
      '<div class="mk-fn-input-head"><span class="mk-fn-input-tag"></span>' +
      '<button type="button" class="mk-fn-input-close" title="取消（Esc）">×</button></div>' +
      '<input class="mk-fn-input-field" type="text" placeholder="写脚注内容…" spellcheck="false" />' +
      '<div class="mk-fn-input-foot"><span>↵ 确定 · Esc 取消</span>' +
      '<button type="button" class="mk-fn-input-ok">确定</button></div>';
    document.body.appendChild(box);

    input = box.querySelector(".mk-fn-input-field");
    box.querySelector(".mk-fn-input-tag").textContent = "脚注 [^]";
    box.querySelector(".mk-fn-input-close").addEventListener("click", () => cancel());
    box.querySelector(".mk-fn-input-ok").addEventListener("click", () => confirm());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); confirm(); }
      else if (e.key === "Escape") { e.preventDefault(); cancel(); }
    });
    // 点到编辑器/别处：按取消处理，免得浮层悬在半空
    document.addEventListener("mousedown", onOutside, true);
  };

  const onOutside = (e) => {
    if (!pending || !box || box.contains(e.target)) return;
    cancel();
  };

  const close = () => {
    box.hidden = true;
    pending = null;
  };

  const confirm = () => {
    if (!pending || !view) return;
    const { label } = pending;
    const value = input.value;
    close();
    insertDefinition(ctx, view, label, value);
    view.focus();
  };

  const cancel = () => {
    if (!pending || !view) return;
    const { label, pos } = pending;
    close();
    revertRef(view, pos, label);
    view.focus();
  };

  const open = (label, pos, anchorPos) => {
    makeBox();
    if (pending) cancel(); // 理论上不会并发，保险
    pending = { label, pos };
    input.value = "";
    box.querySelector(".mk-fn-input-tag").textContent = `脚注 [^${label}]`;
    box.hidden = false;

    // 贴着光标定位，夹在视口内
    const rect = view.coordsAtPos(anchorPos ?? pos);
    const w = 300;
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - w - 8);
    const below = rect.bottom + 8;
    const top = below + 120 < window.innerHeight ? below : Math.max(8, rect.top - 124);
    box.style.left = `${Math.round(left)}px`;
    box.style.top = `${Math.round(top)}px`;
    input.focus();
  };

  openInputSink = (label, pos, anchorPos) => open(label, pos, anchorPos);

  return new Plugin({
    key: FN_KEY,
    view(v) {
      view = v;
      return {
        destroy() {
          document.removeEventListener("mousedown", onOutside, true);
          box?.remove();
          box = null;
          input = null;
          pending = null;
          openInputSink = null;
        },
      };
    },
    appendTransaction(trs, _oldState, newState) {
      if (!trs.length) return null;
      // 取消还原那一条事务不能重新触发检测，否则取消后立刻又弹出来
      if (trs.some((tr) => tr.getMeta(SKIP_DETECT))) return null;
      const found = [];
      // 两条路都要扫：① 批量/输入法一次插入整段 → 从 step 里找；
      // ② 逐字符敲 → 回看光标前的文本是否刚拼出 `[^n]`。
      const hasInsert = trs.some((tr) =>
        tr.steps.some((s) => s instanceof ReplaceStep && s.slice.size > 0));
      for (const tr of trs) found.push(...collectFromTr(tr));
      // 只有真的插入了文本才回看光标前；否则纯选区变化/删字也会把静态的 `[^n]` 当新输入
      if (hasInsert) found.push(...collectAtCursor(newState));
      if (!found.length) return null;
      // 两条路可能对同一处重复命中，按位置去重
      const seen = new Set();
      const unique = found.filter((h) => {
        if (seen.has(h.from)) return false;
        seen.add(h.from);
        return true;
      });

      let result = null;
      const opened = [];
      for (const hit of unique) {
        // 行首的 `[^n]:` 是定义语法，跳过
        let $from;
        try { $from = newState.doc.resolve(hit.from); } catch { continue; }
        if ($from.parentOffset === 0) continue;
        // 代码块 / 已有定义内部不处理
        let inSpecial = false;
        for (let d = $from.depth; d > 0; d--) {
          const t = $from.node(d).type.name;
          if (t === "code_block" || t === "footnote_definition") { inSpecial = true; break; }
        }
        if (inSpecial) continue;

        const refType = footnoteReferenceSchema.type(ctx);
        const node = refType.create({ label: hit.label });
        const base = result || newState.tr;
        result = base.replaceWith(hit.from, hit.from + hit.length, node);
        opened.push({ label: hit.label, pos: hit.from });
      }
      if (!result || !result.docChanged) return null;
      const first = opened[0];
      queueMicrotask(() => open(first.label, first.pos, first.pos));
      return result;
    },
  });
});

/** 斜线菜单命令：在光标处插引用 + 弹输入框（内容由输入框写完后生成到文末）。 */
export const insertFootnoteCommand = $command("InsertFootnote", (ctx) => () => (state, dispatch) => {
  if (!dispatch) return true;
  const view = ctx.get(editorViewCtx);
  const label = nextNumericLabel(state);
  const pos = state.selection.from;
  const refType = footnoteReferenceSchema.type(ctx);
  const node = refType.create({ label });
  dispatch(state.tr.replaceWith(pos, state.selection.to, node));
  openInputSink?.(label, pos, pos);
  return true;
});

export const footnoteEditPlugins = [footnoteDetectPlugin, insertFootnoteCommand];

/** 供斜线菜单 onRun 调用：先清 `/xx` 查询串，再插入脚注。 */
export function runInsertFootnote(ctx) {
  const commands = ctx.get(commandsCtx);
  commands.call(clearTextInCurrentBlockCommand.key);
  commands.call(insertFootnoteCommand.key);
}
