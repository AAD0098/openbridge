/* openbridge — site interactions. No dependencies, no build step. */
(() => {
  "use strict";

  window.__obReady = true;
  document.documentElement.classList.add("js");

  const root = document.documentElement;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const $ = (sel, scope = document) => scope.querySelector(sel);
  const $$ = (sel, scope = document) => [...scope.querySelectorAll(sel)];
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* Theme ---------------------------------------------------------------- */

  const themeToggle = $("#theme-toggle");
  const themeMeta = $('meta[name="theme-color"]');
  const themeColors = { dark: "#0B0F19", light: "#F6F8FB" };

  function applyTheme(theme, persist) {
    root.dataset.theme = theme;
    if (themeMeta) themeMeta.setAttribute("content", themeColors[theme] || themeColors.dark);
    if (themeToggle) {
      themeToggle.setAttribute(
        "aria-label",
        theme === "dark" ? "Switch to light theme" : "Switch to dark theme"
      );
    }
    if (persist) {
      try {
        localStorage.setItem("ob-theme", theme);
      } catch (_) {
        /* storage may be blocked */
      }
    }
  }

  applyTheme(root.dataset.theme === "light" ? "light" : "dark", false);

  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      applyTheme(root.dataset.theme === "dark" ? "light" : "dark", true);
    });
  }

  /* Mobile navigation ---------------------------------------------------- */

  const navToggle = $("#nav-toggle");
  const navLinks = $("#nav-links");

  function closeNav() {
    if (!navLinks || !navToggle) return;
    navLinks.classList.remove("is-open");
    navToggle.setAttribute("aria-expanded", "false");
    navToggle.setAttribute("aria-label", "Open menu");
  }

  if (navToggle && navLinks) {
    navToggle.addEventListener("click", () => {
      const open = navLinks.classList.toggle("is-open");
      navToggle.setAttribute("aria-expanded", String(open));
      navToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    });

    navLinks.addEventListener("click", (event) => {
      if (event.target.closest("a")) closeNav();
    });

    document.addEventListener("click", (event) => {
      if (!navLinks.classList.contains("is-open")) return;
      if (navLinks.contains(event.target) || navToggle.contains(event.target)) return;
      closeNav();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeNav();
    });

    const desktop = window.matchMedia("(min-width: 1081px)");
    if (desktop.addEventListener) {
      desktop.addEventListener("change", (event) => {
        if (event.matches) closeNav();
      });
    }
  }

  /* Copy buttons --------------------------------------------------------- */

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {
      /* fall back below */
    }
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    }
    area.remove();
    return ok;
  }

  document.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-copy]");
    if (!button) return;
    const text = button.getAttribute("data-copy");
    if (!text) return;

    const original = button.textContent;
    const ok = await copyText(text);
    button.textContent = ok ? "Copied" : "Copy failed";
    if (ok) button.classList.add("is-copied");

    window.setTimeout(() => {
      button.textContent = original;
      button.classList.remove("is-copied");
    }, 1400);
  });

  /* Install tabs --------------------------------------------------------- */

  const installTabs = $$(".install-tab");
  const installPanels = $$(".install-panel");

  function activateTab(tab) {
    installTabs.forEach((item) => {
      const active = item === tab;
      item.classList.toggle("is-active", active);
      item.setAttribute("aria-selected", String(active));
      item.tabIndex = active ? 0 : -1;
    });
    const name = tab.dataset.tab;
    installPanels.forEach((panel) => {
      const active = panel.dataset.panel === name;
      panel.classList.toggle("is-active", active);
      panel.hidden = !active;
    });
  }

  installTabs.forEach((tab, index) => {
    tab.addEventListener("click", () => activateTab(tab));
    tab.addEventListener("keydown", (event) => {
      let next = null;
      if (event.key === "ArrowRight") next = (index + 1) % installTabs.length;
      if (event.key === "ArrowLeft") next = (index - 1 + installTabs.length) % installTabs.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = installTabs.length - 1;
      if (next === null) return;
      event.preventDefault();
      installTabs[next].focus();
      activateTab(installTabs[next]);
    });
  });

  /* Reveal + active nav -------------------------------------------------- */

  const revealItems = $$(".reveal");

  if (!reduceMotion.matches && "IntersectionObserver" in window) {
    const revealObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add("is-visible");
          revealObserver.unobserve(entry.target);
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -6% 0px" }
    );
    revealItems.forEach((item) => revealObserver.observe(item));
  } else {
    revealItems.forEach((item) => item.classList.add("is-visible"));
  }

  const navAnchors = $$('.nav-links a[href^="#"]');
  const sectionLinks = new Map();

  navAnchors.forEach((anchor) => {
    const section = document.querySelector(anchor.getAttribute("href"));
    if (section) sectionLinks.set(section, anchor);
  });

  if ("IntersectionObserver" in window && sectionLinks.size) {
    const navObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          navAnchors.forEach((anchor) => anchor.classList.remove("is-active"));
          const link = sectionLinks.get(entry.target);
          if (link) link.classList.add("is-active");
        });
      },
      { rootMargin: "-45% 0px -50% 0px", threshold: 0 }
    );
    sectionLinks.forEach((_, section) => navObserver.observe(section));
  }

  /* Bridge SMIL: respect reduced motion ---------------------------------- */

  const bridgeSvg = $(".bridge-map");
  if (bridgeSvg && reduceMotion.matches && typeof bridgeSvg.pauseAnimations === "function") {
    bridgeSvg.pauseAnimations();
  }

  /* Terminal playback ---------------------------------------------------- */

  const terminalBody = $("#terminal-body");
  const replayButton = $("#term-replay");
  const pauseButton = $("#term-pause");

  const ABORT = Symbol("terminal-abort");
  let runId = 0;
  let paused = false;

  function check(token) {
    if (token !== runId) throw ABORT;
  }

  function scrollTerminal() {
    terminalBody.scrollTop = terminalBody.scrollHeight;
  }

  async function sleep(ms, token) {
    let remaining = ms;
    while (remaining > 0) {
      check(token);
      if (paused) {
        await delay(70);
        continue;
      }
      const step = Math.min(40, remaining);
      await delay(step);
      remaining -= step;
    }
  }

  function addLine(html, className, token) {
    check(token);
    const element = document.createElement("div");
    element.className = className ? `${className} is-new` : "is-new";
    element.innerHTML = html;
    terminalBody.appendChild(element);
    scrollTerminal();
    return element;
  }

  async function type(element, text, cps, token) {
    const interval = 1000 / cps;
    for (const char of text) {
      check(token);
      while (paused) {
        await delay(60);
        check(token);
      }
      element.textContent += char;
      scrollTerminal();
      await delay(Math.max(8, interval));
    }
  }

  function promptLine(token) {
    const line = addLine(
      '<span class="t-prompt">PS C:\\dev\\my-app&gt;</span><span class="t-cmd"></span><span class="t-cursor"></span>',
      "t-line",
      token
    );
    return { line, command: line.querySelector(".t-cmd") };
  }

  function statusLine(glyph, glyphClass, key, value, valueClass, token) {
    return addLine(
      `<span class="${glyphClass}">${glyph}</span><span class="t-key">${key}</span><span class="${valueClass}">${value}</span>`,
      "t-line",
      token
    );
  }

  function clearTerminal(token) {
    check(token);
    terminalBody.innerHTML = "";
    terminalBody.scrollTop = 0;
  }

  function renderFinalState() {
    runId += 1;
    paused = false;
    if (pauseButton) {
      pauseButton.textContent = "Pause";
      pauseButton.setAttribute("aria-pressed", "false");
    }
    terminalBody.innerHTML = `
      <div class="t-banner">
        <div class="t-brand"><span class="t-mark">◈</span> openbridge <span class="t-ver">v0.1.0</span></div>
        <div class="t-tag">Zero-Config Multi-Provider Gateway for Claude Code</div>
      </div>
      <div class="t-line"><span class="t-prompt">PS C:\\dev\\my-app&gt;</span><span class="t-cmd">openbridge claude</span></div>
      <div class="t-line"><span class="t-ok">✓</span><span class="t-key">preflight</span><span class="t-val">opencode 2.5.1 · claude 2.1.347</span></div>
      <div class="t-line"><span class="t-ok">✓</span><span class="t-key">providers</span><span class="t-val">opencode-zen · openrouter · nvidia</span></div>
      <div class="t-line"><span class="t-ok">✓</span><span class="t-key">catalog</span><span class="t-val">38 chat-capable models · 8 free</span></div>
      <div class="t-line"><span class="t-ok">✓</span><span class="t-key">session</span><span class="t-val">model nvidia/qwen3-coder saved · id 7f3a</span></div>
      <div class="t-line"><span class="t-prompt">PS C:\\dev\\my-app&gt;</span><span class="t-cmd">openbridge claude --resume</span></div>
      <div class="t-line"><span class="t-ok">✓</span><span class="t-key">restored</span><span class="t-cyan">nvidia/qwen3-coder</span><span class="t-muted">· same session, same context</span></div>
      <div class="t-line"><span class="t-ok">›</span><span class="t-val">Ready. Type /model any time to switch providers.</span></div>
      <div class="t-final">
        <small>openbridge · Zero-Config Multi-Provider Gateway for Claude Code</small>
        <strong>Your OpenCode models. Inside Claude Code.</strong>
        <span>github.com/d-kavinraja/openbridge</span>
      </div>`;
    scrollTerminal();
  }

  async function playTerminal() {
    if (!terminalBody) return;

    if (reduceMotion.matches) {
      renderFinalState();
      return;
    }

    const token = ++runId;
    paused = false;
    if (pauseButton) {
      pauseButton.textContent = "Pause";
      pauseButton.setAttribute("aria-pressed", "false");
    }
    terminalBody.innerHTML = "";

    try {
      const first = promptLine(token);
      await sleep(350, token);
      await type(first.command, "openbridge claude", 30, token);
      await sleep(450, token);

      addLine(
        '<div class="t-brand"><span class="t-mark">◈</span> openbridge <span class="t-ver">v0.1.0</span></div><div class="t-tag">Zero-Config Multi-Provider Gateway for Claude Code</div>',
        "t-banner",
        token
      );
      await sleep(500, token);

      const rows = [
        ["preflight", "opencode 2.5.1 · claude 2.1.347", "t-val"],
        ["providers", "opencode-zen · openrouter · nvidia", "t-val"],
        ["catalog", "38 chat-capable models · 8 free", "t-val"],
        ["gateway", "127.0.0.1:51423 · local only", "t-cyan"],
        ["claude", "session 7f3a · big-pickle", "t-val"],
      ];

      for (const [key, value, valueClass] of rows) {
        const glyph = key === "gateway" ? "◈" : "✓";
        const glyphClass = key === "gateway" ? "t-cyan" : "t-ok";
        statusLine(glyph, glyphClass, key, value, valueClass, token);
        await sleep(270, token);
      }

      addLine(
        '<span class="t-dim">Tip: type /model inside Claude Code to switch providers mid-session.</span>',
        "t-line",
        token
      );
      await sleep(1100, token);

      clearTerminal(token);
      addLine(
        '<div class="t-appbar-row"><span class="t-appname">Claude Code</span><span class="t-live-pill">● live</span></div><div class="t-appmeta"><span class="t-cyan">big-pickle</span> · opencode · gateway 127.0.0.1:51423</div>',
        "t-appbar",
        token
      );
      await sleep(500, token);

      const message = addLine(
        '<span class="t-prompt-char">&gt;</span><span class="t-msg"></span><span class="t-cursor"></span>',
        "t-msgbox",
        token
      );
      await type(
        message.querySelector(".t-msg"),
        "refactor the auth middleware to rotate refresh tokens",
        55,
        token
      );
      await sleep(450, token);

      addLine(
        '<span class="t-ok">●</span><span>Rewriting refresh-token rotation in src/auth/refresh.js</span>',
        "t-line",
        token
      );
      await sleep(700, token);

      const slash = addLine(
        '<span class="t-prompt-char">&gt;</span><span class="t-msg"></span><span class="t-cursor"></span>',
        "t-msgbox",
        token
      );
      await type(slash.querySelector(".t-msg"), "/model", 32, token);
      await sleep(350, token);

      const picker = addLine(
        '<div class="t-picker-head"><span>Select model</span><span>esc to cancel</span></div>' +
          '<div class="t-option" data-i="0"><span class="t-arrow">❯</span><span>claude-code/opencode/big-pickle</span><span class="t-free">[free]</span></div>' +
          '<div class="t-option" data-i="1"><span class="t-arrow"> </span><span>claude-code/nvidia/qwen3-coder</span><span class="t-free">[free]</span></div>' +
          '<div class="t-option" data-i="2"><span class="t-arrow"> </span><span>claude-code/openrouter/claude-sonnet-5</span></div>',
        "t-picker",
        token
      );
      picker.querySelector('[data-i="0"]').classList.add("is-selected");
      await sleep(750, token);

      picker.querySelectorAll(".t-option").forEach((option) => option.classList.remove("is-selected"));
      picker.querySelectorAll(".t-arrow").forEach((arrow, index) => {
        arrow.textContent = index === 1 ? "❯" : " ";
      });
      picker.querySelector('[data-i="1"]').classList.add("is-selected");
      await sleep(850, token);

      picker.remove();
      addLine(
        '<span class="t-ok">✓</span><span class="t-key">routed</span><span class="t-cyan">nvidia · qwen3-coder</span><span class="t-dim">(mid-session, no restart)</span>',
        "t-line",
        token
      );
      await sleep(420, token);

      addLine(
        '<div class="t-diff-line t-del"><span>-</span><span>const ttl = 60 * 60 * 24 * 30;</span></div>' +
          '<div class="t-diff-line t-add"><span>+</span><span>const ttl = 60 * 15;</span></div>' +
          '<div class="t-diff-line t-add"><span>+</span><span>await rotateRefreshToken(session);</span></div>',
        "t-diff",
        token
      );
      await sleep(900, token);

      addLine(
        '<span class="t-ok">✓</span><span class="t-key">session</span><span class="t-val">model pinned to nvidia/qwen3-coder · resume restores it</span>',
        "t-line",
        token
      );
      await sleep(1400, token);

      clearTerminal(token);
      const second = promptLine(token);
      second.command.textContent = "openbridge claude";
      second.line.querySelector(".t-cursor")?.remove();
      await sleep(250, token);

      addLine(
        '<span class="t-ok">✓</span><span class="t-key">session</span><span class="t-val">model nvidia/qwen3-coder saved · id 7f3a</span>',
        "t-line",
        token
      );
      await sleep(500, token);

      const third = promptLine(token);
      await type(third.command, "openbridge claude --resume", 30, token);
      await sleep(550, token);

      addLine(
        '<span class="t-ok">✓</span><span class="t-key">restored</span><span class="t-cyan">nvidia/qwen3-coder</span><span class="t-muted">· same session, same context</span>',
        "t-line",
        token
      );
      await sleep(400, token);
      addLine(
        '<span class="t-ok">›</span><span class="t-val">Ready. Type /model any time to switch providers.</span>',
        "t-line",
        token
      );
      await sleep(500, token);

      addLine(
        "<small>openbridge · Zero-Config Multi-Provider Gateway for Claude Code</small><strong>Your OpenCode models. Inside Claude Code.</strong><span>github.com/d-kavinraja/openbridge</span>",
        "t-final",
        token
      );
    } catch (error) {
      if (error !== ABORT) console.error(error);
    }
  }

  if (terminalBody) {
    if (replayButton) replayButton.addEventListener("click", playTerminal);

    if (pauseButton) {
      pauseButton.addEventListener("click", () => {
        paused = !paused;
        pauseButton.textContent = paused ? "Resume" : "Pause";
        pauseButton.setAttribute("aria-pressed", String(paused));
      });
    }

    if (reduceMotion.matches) {
      renderFinalState();
    } else if ("IntersectionObserver" in window) {
      const terminalObserver = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          terminalObserver.disconnect();
          window.setTimeout(playTerminal, 450);
        },
        { threshold: 0.2 }
      );
      terminalObserver.observe(terminalBody);
    } else {
      window.setTimeout(playTerminal, 450);
    }
  }

  /* Failover visualizer -------------------------------------------------- */

  const failoverButton = $("#failover-btn");
  const routeStatus = $("#route-status");
  const routeNote = $("#route-note");
  const failoverLog = $("#failover-log");
  const providerRows = $$("#provider-list .provider-row");

  let failed = false;
  const baseLog = failoverLog ? failoverLog.innerHTML : "";
  const baseNote = routeNote ? routeNote.textContent : "";

  function setProviderState(index, state) {
    providerRows.forEach((row, rowIndex) => {
      const value = row.querySelector(".provider-state");
      if (!value) return;
      if (rowIndex === 0) value.textContent = failed && state === "down" ? "401" : rowIndex === index ? "200" : "idle";
      else value.textContent = rowIndex === index ? "200" : "idle";
    });
    if (!failed) {
      providerRows[0].querySelector(".provider-state").textContent = "200";
    }
  }

  function appendLog(text, className) {
    if (!failoverLog) return;
    const span = document.createElement("span");
    span.className = className || "dim";
    span.style.display = "block";
    span.textContent = text;
    failoverLog.appendChild(span);
    failoverLog.scrollTop = failoverLog.scrollHeight;
  }

  if (failoverButton && providerRows.length) {
    failoverButton.addEventListener("click", () => {
      if (!failed) {
        failed = true;
        providerRows[0].classList.remove("is-active");
        providerRows[0].classList.add("is-down");
        providerRows[0].querySelector(".provider-state").textContent = "401";
        providerRows[1].classList.add("is-active");
        providerRows[1].querySelector(".provider-state").textContent = "200";
        providerRows[2].classList.remove("is-active");
        providerRows[2].querySelector(".provider-state").textContent = "idle";

        if (routeStatus) {
          routeStatus.innerHTML = "<i></i> failover → nvidia";
          routeStatus.classList.add("is-warn");
        }
        if (routeNote) {
          routeNote.textContent =
            "The dead provider is marked invalid for this process, the request is rerouted, and the session pin now points at nvidia.";
        }

        appendLog("[route]   opencode-go → 401 · marked invalid", "err");
        appendLog("[route]   failover → nvidia / qwen3-coder", "warn");
        appendLog("[state]   pin healed · session 7f3a → nvidia", "ok");
        appendLog("[route]   answer served silently · TUI untouched", "ok");
        failoverButton.textContent = "Reset route";
      } else {
        failed = false;
        providerRows.forEach((row) => row.classList.remove("is-down", "is-active"));
        providerRows[0].classList.add("is-active");
        providerRows.forEach((row) => {
          row.querySelector(".provider-state").textContent = "idle";
        });
        providerRows[0].querySelector(".provider-state").textContent = "200";
        if (routeStatus) {
          routeStatus.innerHTML = "<i></i> route healthy";
          routeStatus.classList.remove("is-warn");
        }
        if (routeNote) routeNote.textContent = baseNote;
        if (failoverLog) failoverLog.innerHTML = baseLog;
        failoverButton.textContent = "Simulate expired key";
      }
    });
  }

  /* CLI explorer --------------------------------------------------------- */

  const commands = [
    {
      cmd: "openbridge claude",
      desc: "Start Claude Code on your default route with the animated preflight.",
      cat: "start",
    },
    {
      cmd: 'openbridge claude -p "explain this repo"',
      desc: "One-shot print mode. Everything after claude is forwarded untouched.",
      cat: "start",
    },
    {
      cmd: "openbridge claude --resume",
      desc: "Resume a bridged session and restore its saved /model pick.",
      cat: "models",
    },
    {
      cmd: "openbridge claude -r <session-id>",
      desc: "Resume a specific bridged session and restore that session's model.",
      cat: "models",
    },
    {
      cmd: "openbridge -m opencode/big-pickle claude",
      desc: "Start on an explicit model, overriding opencode.json.",
      cat: "models",
    },
    {
      cmd: "openbridge --provider nvidia claude",
      desc: "Start on another connected provider without touching the default.",
      cat: "models",
    },
    {
      cmd: "openbridge --haiku-model <id> claude",
      desc: "Set the route used for Claude Code's lightweight/background calls.",
      cat: "models",
    },
    {
      cmd: "openbridge --list",
      desc: "List chat-capable models for the active provider, then exit.",
      cat: "inspect",
    },
    {
      cmd: "openbridge --provider openrouter --list",
      desc: "Inspect a specific provider's models, including free badges.",
      cat: "inspect",
    },
    {
      cmd: "openbridge --refresh --list",
      desc: "Refresh the OpenCode catalog through opencode models --refresh.",
      cat: "inspect",
    },
    {
      cmd: "openbridge --verbose claude",
      desc: "Log routing and translation decisions to stderr without touching the TUI.",
      cat: "inspect",
    },
    {
      cmd: "openbridge --version",
      desc: "Print the installed version.",
      cat: "inspect",
    },
    {
      cmd: "OPENBRIDGE_MODEL=<id> openbridge claude",
      desc: "Override the initial model with an environment variable.",
      cat: "env",
    },
    {
      cmd: "OPENBRIDGE_FREE_LANE=0 openbridge claude",
      desc: "Disable the keyless free lane and the opencode serve bridge.",
      cat: "env",
    },
    {
      cmd: "OPENBRIDGE_SYNC_TIMEOUT_MS=1000 openbridge claude",
      desc: "Shorten the per-provider /models timeout during preflight.",
      cat: "env",
    },
    {
      cmd: "OPENBRIDGE_NO_UI=1 openbridge claude",
      desc: "Plain output, no animated preflight (NO_COLOR also works).",
      cat: "env",
    },
    {
      cmd: "CLAUDE_PATH=/path/to/claude openbridge claude",
      desc: "Point OpenBridge at a claude binary that is not on PATH.",
      cat: "env",
    },
    {
      cmd: "OPENBRIDGE_TRANSLATION=always-openai openbridge claude",
      desc: "Force OpenAI translation even for Claude-family model ids.",
      cat: "env",
    },
  ];

  const cliList = $("#cli-list");
  const cliSearch = $("#cli-search");
  const cliEmpty = $("#cli-empty");
  const cliChips = $$(".cli-filters .chip");
  let activeCategory = "all";

  function renderCommands() {
    if (!cliList) return;
    const query = (cliSearch?.value || "").trim().toLowerCase();
    const filtered = commands.filter((entry) => {
      const matchesCategory = activeCategory === "all" || entry.cat === activeCategory;
      const haystack = `${entry.cmd} ${entry.desc}`.toLowerCase();
      return matchesCategory && haystack.includes(query);
    });

    cliList.innerHTML = "";
    filtered.forEach((entry) => {
      const row = document.createElement("div");
      row.className = "cli-row";

      const main = document.createElement("div");
      main.className = "cli-row-main";

      const code = document.createElement("code");
      code.className = "cli-cmd";
      code.textContent = entry.cmd;

      const description = document.createElement("p");
      description.className = "cli-desc";
      description.textContent = entry.desc;

      const category = document.createElement("span");
      category.className = "cli-cat";
      category.textContent = entry.cat;
      description.appendChild(category);

      main.append(code, description);

      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "copy-btn";
      copy.setAttribute("data-copy", entry.cmd);
      copy.setAttribute("aria-label", `Copy command: ${entry.cmd}`);
      copy.textContent = "Copy";

      row.append(main, copy);
      cliList.appendChild(row);
    });

    if (cliEmpty) cliEmpty.hidden = filtered.length > 0;
  }

  if (cliSearch) {
    cliSearch.addEventListener("input", renderCommands);
  }

  cliChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      activeCategory = chip.dataset.cat || "all";
      cliChips.forEach((item) => item.classList.toggle("is-active", item === chip));
      renderCommands();
    });
  });

  renderCommands();

  document.addEventListener("keydown", (event) => {
    if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (!cliSearch) return;
    event.preventDefault();
    cliSearch.focus();
    cliSearch.select();
  });

  /* Accordion: one open at a time ---------------------------------------- */

  const accordionItems = $$(".accordion details");
  accordionItems.forEach((item) => {
    item.addEventListener("toggle", () => {
      if (!item.open) return;
      accordionItems.forEach((other) => {
        if (other !== item) other.open = false;
      });
    });
  });

  /* Footer year ---------------------------------------------------------- */

  const year = $("#year");
  if (year) year.textContent = String(new Date().getFullYear());
})();
