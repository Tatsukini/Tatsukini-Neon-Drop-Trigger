// Tatsukini-Neon-Drop-Trigger — 节拍 / build-up / drop 检测 + 自动动画触发
// NEON//SCOPE 插件 · apiVersion 3 · 使用 context.audio.analyze() 与 context.timeline.*
const FONT = '"Cascadia Code", "Consolas", monospace';
const SANS = '"Bahnschrift", "Segoe UI Variable", "Microsoft YaHei UI", sans-serif';
const EFFECT_OPTIONS = [
  ['chroma-shake', '色差震动 CHROMA SHAKE'],
  ['glow', '光晕 GLOW'],
  ['exposure', '曝光闪白 EXPOSURE'],
  ['blur', '模糊 BLUR'],
  ['motion-blur', '动态模糊 MOTION BLUR'],
];

let activeContext = null;

export async function deactivate() {
  try { activeContext?.timeline?.removeGenerated?.(); } catch { /* ignore */ }
  activeContext = null;
}

export async function activate(context) {
  activeContext = context;
  const { audio, settings, hooks, toast, draw, timeline } = context;
  const { clamp } = draw;

  settings.define([
    { key: 'effect', label: 'Drop 效果', type: 'select', default: 'chroma-shake', options: EFFECT_OPTIONS },
    { key: 'strength', label: '效果强度', type: 'range', min: 20, max: 100, step: 5, default: 65, unit: '%' },
    { key: 'duration', label: '持续时间', type: 'range', min: 0.3, max: 3, step: 0.1, default: 0.9, unit: ' s' },
    { key: 'minStrength', label: 'Drop 强度阈值', type: 'range', min: 20, max: 100, step: 5, default: 55, unit: '%' },
    { key: 'maxCount', label: '最多触发数', type: 'range', min: 1, max: 20, step: 1, default: 10 },
    { key: 'minGap', label: '最小间隔', type: 'range', min: 2, max: 20, step: 1, default: 6, unit: ' s' },
    { key: 'buildUps', label: 'Build-up 渐入光晕', type: 'toggle', default: true },
    { key: 'autoGenerate', label: '播放时自动分析并写入时间轴', type: 'toggle', default: true },
  ]);

  let analysis = null;
  let analyzing = false;
  let autoQueued = false;
  let lastAutoKey = '';
  let panelRefresh = null;

  const numSetting = (key, fallback) => {
    const v = Number(settings.get(key, fallback));
    return Number.isFinite(v) ? v : fallback;
  };

  function readCfg() {
    const effect = EFFECT_OPTIONS.some(([value]) => value === settings.get('effect', 'chroma-shake'))
      ? settings.get('effect', 'chroma-shake') : 'chroma-shake';
    return {
      effect,
      strength: clamp(numSetting('strength', 65), 20, 100),
      duration: clamp(numSetting('duration', 0.9), 0.3, 3),
      minStrength: clamp(numSetting('minStrength', 55), 20, 100),
      maxCount: clamp(Math.round(numSetting('maxCount', 10)), 1, 20),
      minGap: clamp(numSetting('minGap', 6), 2, 20),
      buildUps: settings.get('buildUps', true) !== false,
      autoGenerate: settings.get('autoGenerate', true) !== false,
    };
  }

  function getAnalysis() {
    const cached = audio.getAnalysis?.();
    if (cached) analysis = cached;
    return analysis;
  }

  async function ensureAnalysis(force = false) {
    if (analyzing) return analysis;
    if (!audio.hasAudio) {
      if (force) toast('请先加载音频，再做 Drop 分析', 'error');
      return null;
    }
    analyzing = true;
    try {
      const result = await audio.analyze({ force });
      if (result) analysis = result;
      return analysis;
    } catch (err) {
      if (force) toast(`Drop 分析失败：${err?.message || err}`, 'error');
      return null;
    } finally {
      analyzing = false;
    }
  }

  function autoKey(a) {
    const cfg = readCfg();
    return [
      Math.round((Number(a.duration) || 0) * 100),
      (a.drops || []).length,
      (a.buildUps || []).length,
      cfg.effect, cfg.strength, cfg.duration, cfg.minStrength, cfg.maxCount, cfg.minGap, cfg.buildUps,
    ].join(':');
  }

  // 按强度挑 Drop，并用最小间隔避免同一段落里连发多个
  function selectDrops(a, cfg) {
    const minStrength = cfg.minStrength / 100;
    const candidates = (a.drops || []).filter((drop) => drop.strength >= minStrength)
      .sort((x, y) => y.strength - x.strength);
    const picked = [];
    for (const drop of candidates) {
      if (picked.every((item) => Math.abs(item.time - drop.time) >= cfg.minGap)) picked.push(drop);
      if (picked.length >= cfg.maxCount) break;
    }
    return picked.sort((x, y) => x.time - y.time);
  }

  function buildPlan(a, cfg) {
    const drops = selectDrops(a, cfg);
    const plan = [];
    for (const drop of drops) {
      const trigger = {
        time: drop.time,
        duration: cfg.duration,
        effect: cfg.effect,
        amount: Math.round(cfg.strength),
      };
      if (cfg.effect === 'chroma-shake') {
        trigger.jitter = clamp(Math.round(38 + drop.strength * 24), 20, 80);
        trigger.tear = clamp(Math.round(16 + drop.strength * 24), 10, 60);
        trigger.noise = clamp(Math.round(12 + drop.strength * 14), 10, 45);
        trigger.scan = 32;
        trigger.border = 22;
        trigger.sensitivity = 100;
      }
      plan.push(trigger);
      if (cfg.buildUps) {
        const lead = (a.buildUps || [])
          .filter((bu) => Math.abs(bu.end - drop.time) <= 0.8 && drop.time - bu.start >= 0.9)
          .sort((x, y) => Math.abs(x.end - drop.time) - Math.abs(y.end - drop.time))[0];
        if (lead) {
          plan.push({
            time: lead.start,
            duration: Math.min(3, Math.max(0.8, drop.time - lead.start)),
            effect: 'glow',
            amount: clamp(Math.round(24 + lead.strength * 24), 20, 65),
          });
        }
      }
    }
    return plan.sort((x, y) => x.time - y.time);
  }

  function generateFromAnalysis(a, { report = false } = {}) {
    const cfg = readCfg();
    const plan = buildPlan(a, cfg);
    timeline.removeGenerated();
    const created = plan.length ? timeline.addEffects(plan) : [];
    lastAutoKey = autoKey(a);
    if (report) {
      toast(created.length
        ? `已生成 ${created.length} 个 Drop / Build-up 动作，播放时自动触发`
        : '没有达到阈值的 Drop：可把「Drop 强度阈值」调低后重试', created.length ? 'success' : 'info');
    }
    panelRefresh?.();
    return created.length;
  }

  function maybeAutoGenerate() {
    const cfg = readCfg();
    if (!cfg.autoGenerate || autoQueued || analyzing) return;
    if (!audio.hasAudio || !audio.playing) return;
    if (timeline.generated().length) return;
    const a = getAnalysis();
    if (a) {
      if (Math.abs((Number(a.duration) || 0) - (Number(audio.duration) || 0)) > 0.05) {
        // 分析结果对应的不是当前音频（切歌了）；清掉，等新缓存/重新分析
        if (a !== audio.getAnalysis?.()) analysis = null;
        return;
      }
      if (autoKey(a) === lastAutoKey) return;
      autoQueued = true;
      setTimeout(() => {
        autoQueued = false;
        try { generateFromAnalysis(a); } catch (err) { console.warn('[drop-trigger] auto generate failed', err); }
      }, 0);
      return;
    }
    autoQueued = true;
    ensureAnalysis(false).then((res) => {
      autoQueued = false;
      if (!res) return;
      if (autoKey(res) === lastAutoKey) return;
      try { generateFromAnalysis(res); } catch (err) { console.warn('[drop-trigger] auto generate failed', err); }
    });
  }

  context.on('transport', (snap) => {
    if (snap?.playing) maybeAutoGenerate();
  });
  context.on('analysis', () => {
    const a = getAnalysis();
    if (a) maybeAutoGenerate();
  });
  hooks.on('renderer:frame:before', () => {
    const cached = audio.getAnalysis?.();
    if (cached && cached !== analysis) analysis = cached;
    maybeAutoGenerate();
  });

  // 设置改变后允许自动重新生成（清空已生成动作后，下次播放/帧钩子会用新设置重算）
  settings.onChange?.(() => { lastAutoKey = ''; });

  function panelHtml() {
    return `
      <div style="display:flex;flex-wrap:wrap;gap:7px;align-items:center;margin-bottom:9px">
        <button class="mini-action" type="button" data-drop="analyze">分析并生成动作</button>
        <button class="mini-action" type="button" data-drop="generate">按当前设置重新生成</button>
        <button class="mini-action" type="button" data-drop="clear">清除本插件生成的动作</button>
        <span data-drop="status" style="font:600 11px ${FONT};color:var(--accent,#ff4f8b);margin-left:4px"></span>
      </div>
      <div data-drop="stats" style="font:10px/1.7 ${FONT};color:var(--muted,#a68d9a);margin-bottom:5px"></div>
      <div data-drop="list" style="font:9px/1.8 ${FONT};color:var(--dim,#7f685d);word-break:break-all;margin-bottom:6px"></div>
      <p style="margin:0;font:10px/1.7 ${SANS};color:var(--dim,#7f6875)">检测逻辑：离线能量包络 → 相对前 3 秒的骤升点 + ±1.5 秒局部峰值；build-up 为 Drop 前 6 秒内低点到 Drop 的爬升。生成的动作为普通时间轴动画（效果 cue），会随工程保存、播放与导出时由现有动画引擎触发；停用 / 卸载插件或点「清除」会移除它们。</p>`;
  }

  context.registerSettingsPanel({
    id: 'drop-trigger-controls',
    label: 'Drop 检测 / 自动触发',
    mount(envelope) {
      const { container } = envelope;
      container.innerHTML = panelHtml();
      const q = (sel) => container.querySelector(sel);
      const status = q('[data-drop="status"]');
      const stats = q('[data-drop="stats"]');
      const list = q('[data-drop="list"]');

      const render = () => {
        const a = getAnalysis();
        const generated = timeline.generated();
        const cfg = readCfg();
        if (status) {
          status.textContent = generated.length
            ? `已生成 ${generated.length} 个动作`
            : (cfg.autoGenerate ? '自动触发已开启 · 播放时自动生成' : '自动触发已关闭');
        }
        if (stats && a) {
          const selected = selectDrops(a, cfg);
          stats.textContent = `BPM ${a.bpm ? a.bpm.toFixed(1) : '—'}${a.bpmSource === 'midi' ? '（MIDI）' : ''} · 候选 Drop ${(a.drops || []).length} 个 · 本次选中 ${selected.length} 个 · Build-up ${(a.buildUps || []).length} 段`;
        } else if (stats) {
          stats.textContent = '尚未分析：点「分析并生成动作」，或直接播放音频（自动模式下会自动分析）。';
        }
        if (list) {
          const a2 = a || getAnalysis();
          if (!a2) { list.textContent = ''; }
          else {
            const selected = selectDrops(a2, cfg);
            const shown = (a2.drops || []).slice(0, 16);
            const marks = shown.map((drop) => {
              const hit = selected.some((s) => Math.abs(s.time - drop.time) < 0.02);
              return `${hit ? '●' : '○'} ${drop.time.toFixed(2)}s（${Math.round(drop.strength * 100)}%）`;
            });
            list.textContent = `Drop 候选（● 本次选中）：${marks.join('  ')}${(a2.drops || []).length > shown.length ? ' …' : ''}`;
          }
        }
      };
      panelRefresh = render;

      container.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-drop]');
        if (!btn) return;
        const action = btn.dataset.drop;
        if (action === 'clear') {
          const n = timeline.removeGenerated();
          if (analysis) lastAutoKey = autoKey(analysis);
          toast(n ? `已清除 ${n} 个本插件生成的动作` : '没有本插件生成的动作', n ? 'success' : 'info');
          render();
          return;
        }
        if (action === 'analyze' || action === 'generate') {
          if (status) status.textContent = '正在分析…';
          let a = getAnalysis();
          if (!a || action === 'analyze') a = await ensureAnalysis(action === 'analyze');
          if (!a) { render(); return; }
          generateFromAnalysis(a, { report: true });
          render();
        }
      });

      render();
    },
  });

  analysis = audio.getAnalysis?.() || null;
  return undefined;
}
