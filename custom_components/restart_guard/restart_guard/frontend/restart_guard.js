/*
 * restart_guard.js  --  bundled with the Restart Guard integration.
 *
 * Injects a warning into Home Assistant's own "Restart Home Assistant" dialog
 * (3-dot menu) when a timed automation is about to run, and makes the Restart
 * row need a second, deliberate tap.
 *
 * It also guards the restarts that never go near that dialog - the HACS
 * "Restart Home Assistant" button, a restart-required repair, a core/OS/
 * Supervisor update that reboots when it finishes, a host reboot, a dashboard
 * button, Developer Tools - by wrapping the three calls every one of them ends
 * up making, and asking for confirmation there instead. See "guarding the
 * rest" below.
 *
 * And the File editor add-on's own Restart dialog, which restarts through the
 * add-on's backend and so never touches any of those calls - see "file
 * editor" below.
 *
 * The integration registers this file automatically. Nothing to install by
 * hand, no /config/www copy, no extra_module_url entry.
 *
 * Note on the design: when you close the restart dialog, Home Assistant tears
 * down the dialog's rendered content but leaves the empty <dialog-restart>
 * host element in the DOM. Reopening rebuilds the content without ever adding
 * a new node to <home-assistant>, so a childList observer on the app root
 * fires exactly once, on the very first open. Decorating from that observer
 * alone means the banner never comes back after the first close.
 *
 * So: watch the host's own shadow root for the content being rebuilt (instant
 * response), and also poll, so the countdown stays live while the dialog sits
 * open. `.content` only exists while the dialog is open, which makes it a
 * reliable open/closed signal.
 *
 * Verified against Home Assistant 2026.7.
 */
(() => {
  "use strict";

  const SHOW_WHEN_CLEAR = true; // green "safe to restart" note when nothing is due
  const DIALOG_TAG = "dialog-restart";
  const CLASS = "restart-guard-banner";
  const WRAP_CLASS = "restart-guard-wrap";
  const FALLBACK_WINDOW = 6;
  const TICK_MS = 750;
  // how often to ask the sensor to recalculate while a dialog is on screen
  const REFRESH_MS = 5000;
  const MAX_LISTED = 6;

  const root = () => document.querySelector("home-assistant");

  // detects whether the Home Assistant interface is in Spanish
  const isEs = () => {
    const hass = root() && root().hass;
    const lang = (hass && hass.locale && hass.locale.language) || navigator.language || "en";
    return String(lang).toLowerCase().startsWith("es");
  };

  // ---------------------------------------------------------------- data
  function guardState() {
    const hass = root() && root().hass;
    if (!hass) return null;
    const direct = hass.states["sensor.restart_guard"];
    if (direct && direct.attributes && direct.attributes.restart_guard) {
      return direct;
    }
    // survives the entity being renamed, or landing on _2
    for (const id in hass.states) {
      const candidate = hass.states[id];
      if (candidate.attributes && candidate.attributes.restart_guard === true) {
        return candidate;
      }
    }
    return null;
  }

  function guardInfo() {
    const state = guardState();
    if (!state) return { missing: true };
    const attrs = state.attributes || {};
    const mins = parseFloat(state.state);
    const win = parseFloat(attrs.warn_window) || FALLBACK_WINDOW;
    const count = parseInt(attrs.count, 10) || 0;
    const items = attrs.items || [];
    return {
      entityId: state.entity_id,
      mins: isFinite(mins) ? mins : null,
      win: win,
      items: items,
      /*
       * Split at the warn window: what a restart threatens, and what is merely
       * coming up later in the lookahead.
       *
       * A counting-down `for:` is always on the threatened side, however far
       * off it looks. Home Assistant re-arms a clock trigger when it comes
       * back, so a run due in twenty minutes is genuinely safe to restart
       * through - but it never re-arms a `for:` countdown, because it only
       * starts one when it *sees* the state change and a restart means it
       * never saw it. That run is not delayed by restarting. It is cancelled.
       */
      atRisk: items.filter(
        (item) => item.countdown === true || Number(item.minutes) <= win
      ),
      later: items.filter(
        (item) => item.countdown !== true && Number(item.minutes) > win
      ),
      counting: items.filter((item) => item.countdown === true),
      count: count,
      lookahead: parseInt(attrs.lookahead, 10) || 60,
      error: attrs.error || null,
      // runs in progress right now: a restart cuts them off mid-way
      running: attrs.running || [],
      // inside a restricted time window set in the options
      blocked: attrs.blocked === true,
      blockWindow: attrs.block_window || "",
      dueSoon:
        count > 0 &&
        ((isFinite(mins) && mins <= win) ||
          items.some((item) => item.countdown === true)),
      clear:
        count > 0 &&
        isFinite(mins) &&
        mins > win &&
        !items.some((item) => item.countdown === true),
      // Anything part-way through a run is at risk, however long it has been
      // going. A three-hour delay is exactly the case a restart destroys, and
      // it used to read as safe simply for taking a while.
      get warn() {
        return this.blocked || this.dueSoon || this.running.length > 0;
      },
    };
  }

  function forceRefresh(entityId) {
    const hass = root() && root().hass;
    if (!hass || !entityId) return;
    hass
      .callService("homeassistant", "update_entity", { entity_id: entityId })
      .catch(() => {});
  }

  // ---------------------------------------------------------------- view
  /*
   * One rule set for the item rows, shared by the dialog banner and the confirm
   * card so both look identical. Each item is its own row with a bar down the
   * left: the name on top in bold, the time and countdown beneath it, because
   * those are the two things worth reading at a glance.
   *
   * The tints are grey-on-alpha rather than a fixed colour so they sit
   * correctly on both the light and the dark alert backgrounds.
   */
  const ROW_CSS = `
      .rg-row {
        display: block;
        border-left: 3px solid currentColor;
        border-radius: 0 6px 6px 0;
        background: rgba(127, 127, 127, 0.14);
        padding: 5px 8px 5px 9px;
        margin: 5px 0;
      }
      .rg-nm {
        display: block; font-weight: 700; font-size: 14.5px; line-height: 1.35;
      }
      .rg-tm { display: block; font-size: 13px; opacity: 0.8; }
      /*
       * A run already in progress. Everything else on the banner is a
       * prediction; this one is happening, and restarting ends it. So it gets
       * a heavier bar, a stronger fill and full-strength text rather than the
       * dimmed meta line the upcoming rows use.
       */
      .rg-row.rg-live {
        border-left-width: 5px;
        background: rgba(219, 68, 55, 0.18);
      }
      .rg-row.rg-live .rg-tm { opacity: 1; font-weight: 700; }
      .rg-row.rg-live .rg-pill { background: rgba(219, 68, 55, 0.3); }
      /* a row that leads somewhere. Deliberately subtle: the banner is
         there to be read, not clicked, and an obviously clickable row would
         compete with the thing it is warning about. */
      .rg-row.rg-tap { cursor: pointer; }
      .rg-row.rg-tap:hover { background: rgba(127, 127, 127, 0.24); }
      .rg-row.rg-live.rg-tap:hover { background: rgba(219, 68, 55, 0.26); }
      /* the one-off question, asked the first time a row is tapped */
      .rg-ask {
        display: block; margin-top: 8px; padding: 8px 10px;
        border-radius: 6px; background: rgba(127, 127, 127, 0.18);
        font-size: 13px;
      }
      .rg-ask b { display: block; margin-bottom: 6px; font-weight: 700; }
      .rg-ask button {
        font: inherit; font-weight: 700; cursor: pointer;
        margin-right: 8px; padding: 4px 14px; border-radius: 6px;
        border: 1px solid currentColor; background: transparent;
        color: inherit;
      }
      /* which kind of thing this row is: automation, script or Scheduler */
      .rg-pill {
        display: inline-block;
        margin-right: 6px;
        padding: 0 7px;
        border-radius: 999px;
        background: rgba(127, 127, 127, 0.22);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.02em;
        line-height: 17px;
        vertical-align: 1px;
        opacity: 0.95;
        white-space: nowrap;
      }
      /* the second-tap prompt: a filled bar, so it is obvious the state changed */
      .rg-armed {
        display: block; margin-top: 10px; padding: 7px 10px;
        font-weight: 700; text-align: center; border-radius: 6px;
        background: rgba(219, 68, 55, 0.16);
      }
  `;

  /** Only used when ha-alert is unavailable; ha-alert brings its own styling. */
  function styleTag() {
    const style = document.createElement("style");
    style.className = CLASS + "-style";
    style.textContent = `
      .${WRAP_CLASS} { margin: 0 16px 8px; }
      .${WRAP_CLASS}[hidden] { display: none; }
      .${CLASS} {
        padding: 12px 16px;
        border-radius: 12px;
        font-size: 14px;
        line-height: 1.5;
        border: 1px solid transparent;
      }
      .${CLASS}.warn {
        background: rgba(219, 68, 55, 0.12);
        border-color: rgba(219, 68, 55, 0.6);
        color: var(--primary-text-color);
      }
      .${CLASS}.clear {
        background: rgba(67, 160, 71, 0.12);
        border-color: rgba(67, 160, 71, 0.45);
        color: var(--primary-text-color);
      }
      .${CLASS} .rg-title { font-weight: 600; display: block; margin-bottom: 4px; }
      .rg-line { display: block; }
      .rg-hint { display: block; margin-top: 6px; opacity: 0.75; }
      ${ROW_CSS}
    `;
    return style;
  }

  function esc(text) {
    return String(text == null ? "" : text).replace(/[&<>"]/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
    }[ch]));
  }

  /** Clock time in the user's own 12/24-hour preference. */
  function clockTime(item) {
    const hass = root() && root().hass;
    const stamp = item && item.at_ts;
    if (!hass || !stamp) return (item && item.when) || "";
    const locale = hass.locale || {};
    const opts = { hour: "numeric", minute: "2-digit" };
    const lang = locale.language || undefined;
    const when = new Date(stamp * 1000);
    try {
      if (locale.time_format === "12") {
        return when.toLocaleTimeString(lang, { ...opts, hour12: true });
      }
      if (locale.time_format === "24") {
        return when.toLocaleTimeString(lang, { ...opts, hour12: false });
      }
      if (locale.time_format === "system") {
        return when.toLocaleTimeString(undefined, opts);
      }
      return when.toLocaleTimeString(lang, opts); // "language" / unset
    } catch (err) {
      return item.when || "";
    }
  }

  function relative(minutes) {
    const mins = Number(minutes);
    if (!isFinite(mins)) return "";
    const es = isEs();
    if (mins < 1) return es ? "en menos de 1 min" : "in under a minute";
    if (mins < 60) return es ? `en ${Math.round(mins)} min` : `in ${Math.round(mins)} min`;
    const hours = Math.floor(mins / 60);
    const rest = Math.round(mins % 60);
    if (rest === 0) return es ? `en ${hours} h` : `in ${hours} hr`;
    return es ? `en ${hours} h ${rest} min` : `in ${hours} hr ${rest} min`;
  }

  /**
   * One item as its own row: name on top, time and countdown beneath, with a
   * coloured bar down the left. Names and times are what you actually need to
   * read, so they get their own lines rather than being buried in a sentence.
   */
  /*
   * Tapping a row opens whatever it is about.
   *
   * The answer lives with the integration, not in this browser. It used to be
   * `localStorage`, which meant the question came back on every phone, tablet
   * and laptop in the house, and once answered there was nowhere to go and
   * change it. Both readings now come off the sensor - `open_on_tap` is the
   * setting, `tap_answered` is whether anyone has been asked - so answering it
   * anywhere answers it everywhere, and the options form can flip it back.
   */
  function guardAttrs() {
    const state = guardState();
    return (state && state.attributes) || {};
  }

  /*
   * The answer takes about a second to come back around through the sensor.
   * Without covering that gap, a second tap inside the same second gets asked
   * the same question again, which reads as the first answer not having taken.
   * Time-boxed on purpose: if the call really did fail, this expires and the
   * prompt comes back, rather than pretending forever that it saved.
   */
  let optimistic = null;

  /** "yes" / "no" / null for never asked. */
  function tapPreference() {
    const attrs = guardAttrs();
    if (
      attrs.tap_answered === false &&
      optimistic &&
      Date.now() < optimistic.until
    ) {
      return optimistic.answer;
    }
    if (attrs.open_on_tap === false) return "no";
    // absent `tap_answered` means an older sensor that predates it; treat that
    // as answered rather than interrogating people who already had this working
    if (attrs.tap_answered === false) return null;
    return "yes";
  }

  /** Whether a row should be tappable at all. */
  function tapsEnabled() {
    // absent means an older sensor that predates the option, and the feature
    // is harmless enough to default on rather than vanish silently
    return guardAttrs().open_on_tap !== false;
  }

  /** Record the answer for every device at once. */
  function rememberTap(answer) {
    optimistic = { answer: answer ? "yes" : "no", until: Date.now() + 10000 };
    const hass = root() && root().hass;
    if (!hass || !hass.callService) return;
    // nothing to do on failure: the prompt simply appears again next time,
    // which is a better outcome than a preference that silently didn't save.
    // (The service is admin-only, so a non-admin's call is refused - caught
    // here so it doesn't surface as an unhandled rejection.)
    Promise.resolve(
      hass.callService("restart_guard", "set_open_on_tap", { enabled: !!answer })
    ).catch(() => {});
  }

  /** Where a row leads, or null if nothing sensible to open. */
  function targetFor(entityId) {
    const hass = root() && root().hass;
    if (!hass || !entityId) return null;
    const state = hass.states[entityId];
    if (!state) return null;
    const domain = entityId.split(".")[0];
    const id = state.attributes && state.attributes.id;
    if (domain === "automation" && id) return `/config/automation/edit/${id}`;
    if (domain === "script") {
      return `/config/script/edit/${entityId.split(".")[1]}`;
    }
    // A schedule has no page of its own. The Scheduler component is backend
    // only - what you edit it with is a card, on whichever dashboard its owner
    // happened to put it - so there is nothing to discover and no id to link
    // to. If they have told us the dashboard, open that; the card is on it.
    if (isSchedule(state)) {
      const path = guardAttrs().scheduler_path;
      if (path) return String(path);
    }
    return null; // anything else opens its more-info dialog instead
  }

  /**
   * A Scheduler entity, recognised by what it publishes rather than by its id -
   * the same two attributes `schedules.is_schedule` checks on the backend, and
   * deliberately the same two, so a row cannot be a schedule to one half of
   * this integration and not the other.
   */
  function isSchedule(state) {
    const attrs = (state && state.attributes) || {};
    return "next_trigger" in attrs && "timeslots" in attrs;
  }

  function openEntity(entityId) {
    const app = root();
    if (!app || !entityId) return;

    /*
     * Whatever dialog the row was drawn in has to go first.
     *
     * The restart dialog closes itself when the page navigates, which is why
     * this was not needed while the rows only lived there. A more-info dialog
     * does not: it stays put, floating on top of the automation you just asked
     * to be shown, which looks like the tap did nothing.
     */
    const host = openModalHost();
    if (host) dismissHost(host);

    const path = targetFor(entityId);
    if (path) {
      history.pushState(null, "", path);
      window.dispatchEvent(new CustomEvent("location-changed", {
        detail: { replace: false }, bubbles: true, composed: true,
      }));
      return;
    }
    // A Scheduler switch, a helper, anything without an editor of its own.
    // One dialog replacing another, so let the first finish closing - opening
    // the new one in the same tick can land under the one being dismissed.
    const show = () =>
      app.dispatchEvent(new CustomEvent("hass-more-info", {
        detail: { entityId: entityId }, bubbles: true, composed: true,
      }));
    if (host) setTimeout(show, 150);
    else show();
  }

  function row(name, detail, pill, extra, entityId) {
    const tappable = entityId && tapsEnabled();
    const classes =
      "rg-row" + (extra ? " " + extra : "") + (tappable ? " rg-tap" : "");
    return (
      `<span class="${classes}"${tappable ? ` data-rg-entity="${esc(entityId)}"` : ""}>` +
      `<span class="rg-nm">${esc(name)}</span>` +
      `<span class="rg-tm">` +
      (pill ? `<span class="rg-pill">${esc(pill)}</span>` : "") +
      `${esc(detail)}</span></span>`
    );
  }

  /**
   * Where the run came from. Worth saying on every row rather than only in the
   * title: a warning can list an automation and a schedule together, and what
   * you do about it differs depending on which one it is.
   */
  function kindOf(item) {
    if (item && item.source === "schedule") return "Scheduler";
    if (String((item && item.entity_id) || "").startsWith("script.")) return "Script";
    return isEs() ? "Automatización" : "Automation";
  }

  /** The pill already says "Scheduler", so drop a redundant name prefix. */
  function trimKind(name) {
    return String(name == null ? "" : name).replace(/^Schedule:\s*/i, "");
  }

  function describe(item) {
    /*
     * A counting-down `for:` gets the same treatment as a run in progress,
     * because it is the same kind of loss. The countdown is ticking now and
     * restarting throws it away - Home Assistant never re-arms one, so the run
     * simply does not happen. Saying only "in 25 min" reads like an ordinary
     * upcoming run, which is exactly the wrong impression.
     */
    if (item.countdown === true) {
      const suffix = isEs() ? "reiniciar lo cancela" : "restarting cancels it";
      return row(
        trimKind(item.alias),
        `${clockTime(item)} · ${relative(item.minutes)} — ${suffix}`,
        kindOf(item),
        "rg-live",
        item.entity_id
      );
    }
    return row(
      trimKind(item.alias),
      `${clockTime(item)} · ${relative(item.minutes)}`,
      kindOf(item),
      null,
      item.entity_id
    );
  }

  /** "for 12 s" / "for 4 min" / "for 3 hr 20 min" - how long it has been going. */
  function ago(seconds) {
    if (seconds == null || !isFinite(seconds)) return "";
    const es = isEs();
    if (!(seconds >= 60)) {
      return es ? `hace ${Math.round(seconds)} s` : `for ${Math.round(seconds)} s`;
    }
    const mins = Math.round(seconds / 60);
    if (!(mins >= 60)) {
      return es ? `hace ${mins} min` : `for ${mins} min`;
    }
    const hours = Math.floor(mins / 60);
    const rest = mins % 60;
    if (es) return rest ? `hace ${hours} h ${rest} min` : `hace ${hours} h`;
    return rest ? `for ${hours} hr ${rest} min` : `for ${hours} hr`;
  }

  /**
   * A run in progress. Said plainly and marked out from the upcoming rows,
   * because this is the one case where the damage is certain rather than
   * predicted: the automation is running now, and restarting ends it here.
   * How long it has been going is context, not the point.
   */
  function describeRun(run) {
    const detail = ago(run.seconds_ago);
    const es = isEs();
    const text = detail
      ? (es ? `Ejecutándose (${detail}) — reiniciar lo detendrá` : `Still running ${detail} — restarting stops it`)
      : (es ? "Ejecutándose — reiniciar lo detendrá" : "Still running — restarting stops it");
    return row(
      trimKind(run.alias),
      text,
      kindOf(run),
      "rg-live",
      run.entity_id
    );
  }

  function plural(count, one, many) {
    return count === 1 ? one : many.replace("{n}", String(count));
  }

  /** "in the next hour" / "in the next 25 min", for the lookahead window. */
  function horizon(minutes) {
    const mins = parseInt(minutes, 10);
    const es = isEs();
    if (!isFinite(mins)) return es ? "más tarde" : "later";
    if (mins === 60) return es ? "en la próxima hora" : "in the next hour";
    if (mins % 60 === 0) return es ? `en las próximas ${mins / 60} h` : `in the next ${mins / 60} hr`;
    return es ? `en los próximos ${mins} min` : `in the next ${mins} min`;
  }

  /** Returns { type: "error"|"success", title, body } or null to hide. */
  function describeState(info, armed) {
    if (!info || info.missing) return null;
    const es = isEs();

    if (info.warn) {
      // Every run in progress, first and together. A long-running one used to
      // be listed underneath the upcoming rows, which buried the one line on
      // screen describing damage that is certain rather than predicted.
      const runLines = info.running.slice(0, MAX_LISTED).map(describeRun).join("");
      // only what a restart would actually put at risk: the rest of the
      // lookahead is context, and reading it is what makes this slow
      const dueLines = info.dueSoon
        ? info.atRisk.slice(0, MAX_LISTED).map(describe).join("")
        : "";
      const hidden = info.dueSoon ? info.atRisk.length - MAX_LISTED : 0;
      const more =
        (hidden >= 1
          ? `<span class="rg-line">${
              es
                ? `…y ${hidden} más dentro de la ventana`
                : `…and ${hidden} more inside the window`
            }</span>`
          : "") +
        (info.dueSoon && info.later.length
          ? `<span class="rg-line">+${info.later.length} ${
              es ? "más" : "more"
            } ${horizon(info.lookahead)}</span>`
          : "");

      // lead with the number that decides it: how long you have
      const midRun = info.running.length;
      const counting = (info.counting || []).length;
      let title;
      if (info.blocked && (midRun || info.dueSoon)) {
        title = es
          ? `Bloqueo horario (${info.blockWindow}) — y tareas activas`
          : `Time restriction (${info.blockWindow}) — and active tasks`;
      } else if (info.blocked) {
        title = es
          ? `Reinicio restringido por horario (${info.blockWindow})`
          : `Restart restricted by schedule (${info.blockWindow})`;
      } else if (midRun && info.dueSoon) {
        title = es
          ? `Espera — hay algo ejecutándose, próxima ejecución ${relative(info.mins)}`
          : `Wait — something is running, next run ${relative(info.mins)}`;
      } else if (midRun) {
        title = es
          ? plural(
              midRun,
              "Espera — hay 1 automatización ejecutándose ahora mismo",
              "Espera — hay {n} automatizaciones ejecutándose ahora mismo"
            )
          : plural(
              midRun,
              "Wait — an automation is running right now",
              "Wait — {n} automations are running right now"
            );
      } else if (counting) {
        // not "next run in 25 min": that reads as something a restart merely
        // delays, and this is one a restart cancels
        title = es
          ? plural(
              counting,
              "Espera — hay 1 cuenta atrás activa ahora mismo",
              "Espera — hay {n} cuentas atrás activas ahora mismo"
            )
          : plural(
              counting,
              "Wait — an automation is counting down right now",
              "Wait — {n} automations are counting down right now"
            );
      } else {
        title = es
          ? `Espera — próxima ejecución ${relative(info.mins)}`
          : `Wait — next run ${relative(info.mins)}`;
      }

      // restricted time window notice
      const blockLine = info.blocked
        ? `<span class="rg-line">${
            es
              ? `Estás dentro de una franja horaria restringida (<b>${esc(info.blockWindow)}</b>).`
              : `You are inside a restricted time window (<b>${esc(info.blockWindow)}</b>).`
          }</span>`
        : "";

      const hints = [];
      if (info.blocked) {
        hints.push(
          es
            ? "El reinicio está restringido por horario, pero puedes forzarlo bajo tu responsabilidad."
            : "Restarting is restricted during this time window, but you can override it at your own risk."
        );
      }
      if (midRun) {
        hints.push(
          es
            ? "Reiniciar ahora interrumpirá la ejecución a medias y se perderán los pasos pendientes."
            : "Restarting now cuts a run off part-way through, so any steps after a wait or delay never happen."
        );
      }
      if (counting) {
        hints.push(
          es
            ? "Una espera 'for:' en curso se cancela al reiniciar y no se reanuda después."
            : "A waiting `for:` countdown is thrown away by a restart and never resumes, so that run does not happen at all - not even late."
        );
      }
      if (info.dueSoon && !counting) {
        hints.push(
          es
            ? "Un reinicio tarda 30-90 segundos y los disparadores de hora perdidos no se ejecutan después."
            : "A restart takes 30-90 seconds, and missed time triggers are not replayed."
        );
      }

      const armedText = es
        ? "Pulsa Reiniciar de nuevo para continuar de todos modos"
        : "Tap Restart again to go ahead anyway";

      return {
        type: "error",
        title: title,
        body:
          blockLine +
          runLines +
          dueLines +
          more +
          `<span class="rg-hint">${esc(hints.join(" "))}</span>` +
          (armed ? `<span class="rg-armed">${armedText}</span>` : ""),
      };
    }

    if (!SHOW_WHEN_CLEAR) return null;

    if (info.clear) {
      const next = info.items[0];
      // outside the warning window, so it is safe - but say what is coming and
      // when, rather than the blanket "nothing scheduled" that reads as a lie
      return {
        type: "success",
        title: next
          ? (es
              ? `Seguro reiniciar — próxima ejecución ${relative(next.minutes)}`
              : `Safe to restart — next run ${relative(next.minutes)}`)
          : (es ? "Seguro reiniciar" : "Safe to restart"),
        body: next ? describe(next) : "",
      };
    }

    return {
      type: "success",
      title: es ? "Seguro reiniciar" : "Safe to restart",
      body:
        `<span class="rg-line">${
          es
            ? `No hay nada programado en los próximos ${info.lookahead} minutos ni nada ejecutándose.`
            : `Nothing scheduled in the next ${info.lookahead} minutes, and nothing is mid-run.`
        }</span>` +
        (info.error
          ? `<span class="rg-hint">${
              es ? "Restart Guard reportó:" : "Restart Guard reported:"
            } ${esc(info.error)}</span>`
          : ""),
    };
  }

  /** What the rendered banner will look like, used as the repaint key. */
  function signature(view) {
    return view ? [view.type, view.title, view.body].join("~") : "hidden";
  }

  /*
   * One listener per container rather than one per row: the body is replaced
   * wholesale on every repaint, so anything bound to a row would be thrown
   * away within the second.
   */
  function bindTaps(container) {
    if (!container || container.__rgTaps) return;
    container.__rgTaps = true;
    /*
     * Leaving, from wherever this row was drawn.
     *
     * The confirm prompt is the one that matters here. It is a question the
     * restart is waiting on the answer to, so wandering off to look at an
     * automation without settling it would leave the call hanging forever.
     * Tapping a row is not a confirmation, so the prompt sets this to its own
     * cancel and the restart is refused - which is the safe direction, and the
     * obvious reading of "I want to go and look at that first".
     */
    const leaving = () => {
      const hook = container.__rgOnLeave;
      if (typeof hook === "function") hook();
    };
    container.addEventListener("click", (event) => {
      const path = event.composedPath ? event.composedPath() : [event.target];

      const answer = path.find(
        (node) => node && node.dataset && node.dataset.rgAsk
      );
      if (answer) {
        event.preventDefault();
        event.stopPropagation();
        const yes = answer.dataset.rgAsk === "yes";
        rememberTap(yes);
        const pending = container.__rgPending;
        container.__rgPending = null;
        const bar = container.querySelector(".rg-ask");
        if (bar) bar.remove();
        if (yes && pending) {
          leaving();
          openEntity(pending);
        }
        return;
      }

      const rowNode = path.find(
        (node) => node && node.dataset && node.dataset.rgEntity
      );
      if (!rowNode) return;
      event.preventDefault();
      event.stopPropagation();

      const entityId = rowNode.dataset.rgEntity;
      if (tapPreference() === "yes") {
        leaving();
        openEntity(entityId);
        return;
      }
      // never asked before: ask once, and act on the answer rather than
      // making them tap twice for the same thing
      if (container.querySelector(".rg-ask")) return;
      container.__rgPending = entityId;
      const bar = document.createElement("span");
      bar.className = "rg-ask";
      bar.innerHTML = isEs()
        ? "<b>¿Abrir el elemento al pulsar sobre una fila?</b>" +
          '<button type="button" data-rg-ask="yes">Sí</button>' +
          '<button type="button" data-rg-ask="no">No</button>'
        : "<b>Open it when you tap a row?</b>" +
          '<button type="button" data-rg-ask="yes">Yes</button>' +
          '<button type="button" data-rg-ask="no">No</button>';
      container.appendChild(bar);
    });
  }

  function apply(parts, view) {
    if (!view) {
      parts.wrap.hidden = true;
      return;
    }
    parts.wrap.hidden = false;
    bindTaps(parts.alert || parts.body);

    if (parts.alert) {
      parts.alert.setAttribute("alert-type", view.type);
      parts.alert.setAttribute("title", view.title);
      parts.alert.innerHTML = view.body;
      return;
    }
    // fallback styling when ha-alert is not registered
    parts.box.className = `${CLASS} ${view.type === "error" ? "warn" : "clear"}`;
    parts.box.innerHTML =
      `<span class="rg-title">${
        view.type === "error" ? "&#9888;&#65039; " : "&#10003; "
      }${esc(view.title)}</span>` + view.body;
  }

  // ------------------------------------------------------ guarding the rest
  /*
   * Everything that restarts Home Assistant from outside the restart dialog -
   * the HACS "Restart Home Assistant" button, a core update that installs and
   * then reboots on its own, a restart-required repair, a dashboard button,
   * Developer Tools - leaves the frontend as one of only three kinds of call:
   * a service call, a supervisor websocket message, or a REST call. Wrapping
   * those three guards every one of those paths at once, rather than trying to
   * decorate each dialog by hand and re-doing it every time one is redesigned.
   *
   * The bias is the same as the sensor's: anything we are not sure about goes
   * through untouched, and a missing or unavailable sensor never blocks.
   */
  const getActions = () => {
    const es = isEs();
    return {
      restart: {
        key: "restart",
        confirm: es ? "Reiniciar de todos modos" : "Restart anyway",
        proceed: es ? "Reiniciar ahora" : "Restart now",
        cancelled: es ? "Reinicio cancelado por Restart Guard" : "Restart cancelled by Restart Guard",
        note: "",
      },
      update: {
        key: "update",
        confirm: es ? "Actualizar de todos modos" : "Update anyway",
        proceed: es ? "Actualizar ahora" : "Update now",
        cancelled: es ? "Actualización cancelada por Restart Guard" : "Update cancelled by Restart Guard",
        note: es
          ? "Una actualización del Core tarda varios minutos y reinicia el sistema al terminar, por lo que también se perderá lo que toque durante ese tiempo."
          : "A core update installs for several minutes and then restarts on its own, so anything due while it works is missed too.",
      },
      reboot: {
        key: "reboot",
        confirm: es ? "Reiniciar equipo de todos modos" : "Reboot anyway",
        proceed: es ? "Reiniciar equipo ahora" : "Reboot now",
        cancelled: es ? "Reinicio del equipo cancelado por Restart Guard" : "Reboot cancelled by Restart Guard",
        note: es
          ? "Un reinicio completo del host tarda bastante más que reiniciar Home Assistant."
          : "A host reboot takes noticeably longer than a Home Assistant restart.",
      },
      shutdown: {
        key: "shutdown",
        confirm: es ? "Apagar de todos modos" : "Shut down anyway",
        proceed: es ? "Apagar ahora" : "Shut down now",
        cancelled: es ? "Apagado cancelado por Restart Guard" : "Shutdown cancelled by Restart Guard",
        note: es
          ? "Nada volverá a ejecutarse hasta que enciendas el equipo manualmente."
          : "Nothing runs again until the machine is powered back on by hand.",
      },
    };
  };

  /*
   * A confirmed action gets a short grace period so the same restart is not
   * questioned twice on its way down through two layers. It is scoped to the
   * KIND of action that was approved: a blanket window let an approved restart
   * wave a core update through behind it, which is how one slipped past.
   */
  const BYPASS_MS = 15000;
  // a silent pass-through only has to survive the hop to the next layer, which
  // takes about half a second - it should not linger like a real approval
  const HANDOFF_MS = 5000;
  let bypass = { until: 0, key: null };
  const allowOnce = (action, ms) => {
    const duration = ms || BYPASS_MS;
    bypass = {
      until: Date.now() + duration,
      key: (action && action.key) || "restart",
    };
    const hass = root() && root().hass;
    const call = (hass && hass.__rgCallService) || (hass && hass.callService);
    if (call) {
      Promise.resolve(
        // no error toast: it is admin-only, and a refusal here is not news -
        // the restart itself will say so
        call(
          "restart_guard",
          "allow_override",
          { seconds: Math.max(5, Math.ceil(duration / 1000)) },
          undefined,
          false
        )
      ).catch(() => {});
    }
  };
  const bypassed = (action) =>
    !(Date.now() >= bypass.until) && !!action && bypass.key === action.key;

  /*
   * Updates that restart something when they finish. The Operating System is
   * deliberately NOT one of them: installing it only stages the new image and
   * raises a "system reboot required" repair, leaving Home Assistant running.
   * That reboot is guarded in its own right, so warning at install time would
   * be warning about an action that cannot interrupt anything - and teaching
   * you to click through the prompt that does matter. Verified on HA OS 18.2:
   * the update entity went to 18.2 while Supervisor still reported 18.1.
   */
  const CORE_UPDATE_ID = /^update\.home_assistant_(core|supervisor)_update$/;
  const CORE_UPDATE_TITLES = ["home assistant core", "home assistant supervisor"];

  function asArray(value) {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
  }

  function calledEntities(data, target) {
    const found = [];
    for (const source of [data, target]) {
      if (source && typeof source === "object") {
        for (const id of asArray(source.entity_id)) {
          if (typeof id === "string") found.push(id);
        }
      }
    }
    return found;
  }

  /**
   * Does installing this update restart Home Assistant by itself?
   *
   * Core and Supervisor do. Nothing else does - not the Operating System, not
   * add-ons, not HACS integrations or cards. They stage the new version and
   * leave Home Assistant running until somebody restarts it by hand.
   */
  function isCoreUpdate(entityId) {
    if (CORE_UPDATE_ID.test(entityId)) return true;
    const hass = root() && root().hass;
    const state = hass && hass.states[entityId];
    const title = state && state.attributes && state.attributes.title;
    return (
      !!title &&
      CORE_UPDATE_TITLES.indexOf(String(title).trim().toLowerCase()) !== -1
    );
  }

  function classifyService(domain, service, data, target) {
    const dom = String(domain || "").toLowerCase();
    const srv = String(service || "").toLowerCase();
    const actions = getActions();
    if (dom === "homeassistant" && srv === "restart") return actions.restart;
    if (dom === "button" && srv === "press") {
      const entities = calledEntities(data, target).map((e) => e.toLowerCase());
      // each asks about what it actually does: "restart anyway" on a button
      // that switches the machine off is the wrong question
      if (entities.includes("button.host_shutdown")) return actions.shutdown;
      if (entities.includes("button.host_reboot")) return actions.reboot;
      if (
        entities.includes("button.homeassistant_restart") ||
        entities.includes("button.home_assistant_restart")
      ) {
        return actions.restart;
      }
    }
    if (dom === "hassio" && srv === "host_reboot") return actions.reboot;
    if (dom === "hassio" && srv === "host_shutdown") return actions.shutdown;
    if (dom === "update" && srv === "install") {
      return calledEntities(data, target).some(isCoreUpdate) ? actions.update : null;
    }
    return null;
  }

  /** Supervisor calls travel as websocket messages, not as service calls. */
  function classifyMessage(message) {
    if (!message || typeof message !== "object") return null;
    const type = String(message.type || "").toLowerCase();
    if (type === "call_service") {
      return classifyService(
        message.domain,
        message.service,
        message.service_data,
        message.target
      );
    }
    let path = "";
    if (type === "supervisor/api") {
      path = String(message.endpoint || "").toLowerCase();
    } else if (type.indexOf("hassio/") === 0) {
      path = "/" + type.slice("hassio/".length);
    } else {
      return null;
    }
    const actions = getActions();
    // match on the leading path, not the whole string: these endpoints take a
    // trailing version or sub-path often enough that an exact compare misses
    if (/^\/core\/restart(\/|$)/.test(path)) return actions.restart;
    if (/^\/host\/reboot(\/|$)/.test(path)) return actions.reboot;
    if (/^\/(host\/shutdown|core\/stop)(\/|$)/.test(path)) return actions.shutdown;
    // /os/update stages the image and reboots nothing - see CORE_UPDATE_ID
    if (/^\/(core|supervisor)\/update(\/|$)/.test(path)) return actions.update;
    return null;
  }

  /*
   * Repair flows are the odd one out: "Restart required" from HACS is fixed by
   * the *backend* calling homeassistant.restart, so there is no service call to
   * catch here. What there is, is the REST call that submits the fix - so
   * remember which flows came from a restart-flavoured issue and ask then.
   */
  const restartFlows = new Set();
  const RESTARTY = /restart|reboot/i;

  /*
   * What kind of issue this fix flow is for. Most repairs say it in the
   * issue_id ("restart_required_..."), but Supervisor-reported ones are
   * identified by a bare uuid - including "settings were changed which require
   * a system reboot" - so the id alone silently misses them. When the id says
   * nothing, ask the repairs list what the issue actually is.
   */
  async function issueIsRestarty(parameters) {
    const issue = parameters && (parameters.issue_id || parameters.issue);
    if (typeof issue === "string" && RESTARTY.test(issue)) return true;
    try {
      const hass = root() && root().hass;
      if (!hass || !hass.connection) return false;
      const listed = await hass.connection.sendMessagePromise({
        type: "repairs/list_issues",
      });
      const match = (listed.issues || []).find(
        (row) =>
          row.issue_id === issue &&
          (!parameters.handler || row.domain === parameters.handler)
      );
      if (!match) return false;
      return RESTARTY.test(
        [match.translation_key, match.issue_domain, match.issue_id]
          .filter(Boolean)
          .join(" ")
      );
    } catch (err) {
      return false; // never let a lookup failure block a repair
    }
  }

  /**
   * Where inside a host dialog a card should actually go.
   *
   * The `<dialog>` and the white sheet you can see are the same box on a wide
   * screen, so prepending to the dialog put the card neatly at the top of the
   * sheet. On a phone they are not: the dialog fills the screen and the sheet
   * is an inner element anchored to the bottom of it. A card prepended to the
   * dialog then lands in the dimmed area *above* the sheet, floating over the
   * page behind - which is where it was reported, and it looked broken.
   *
   * So aim for the sheet. Returns null when there isn't one *yet* - the dialog
   * is built in stages and the sheet can arrive a frame or two after the
   * `<dialog>` does, so the caller waits rather than falling back immediately.
   * Falling back early is what puts the card in the dimmed area.
   */
  function cardSlot(host) {
    if (!host) return null;
    for (const selector of [".body", ".content", ".mdc-dialog__content"]) {
      const inner = host.querySelector(selector);
      if (inner) return inner;
    }
    return null;
  }

  /**
   * The sheet if we can find one, the dialog itself once waiting has stopped
   * being reasonable. Some dialogs genuinely have no inner surface, and a
   * banner in an awkward place still beats no banner at all.
   */
  function cardSlotOrHost(host, graceLeft) {
    return cardSlot(host) || (graceLeft <= 0 ? host : null);
  }

  // how many 150ms attempts to spend waiting for a sheet to appear before
  // settling for the dialog itself - about a second and a half
  const GRACE_TRIES = 10;

  const BANNER_CLASS = "rg-banner";
  /*
   * Put the guard's verdict inside whatever dialog is open, as it opens.
   *
   * Home Assistant's own restart dialog carries it already. Nothing else did -
   * a restart-required repair, and an update that reboots when it finishes,
   * both only spoke up once you had committed, which is after the decision you
   * wanted help with.
   *
   * There used to be a brief floating strip for this instead. It was worse in
   * both directions: it appeared after the fact, and it disappeared on a timer,
   * so the answer was gone by the time you looked for it. This is the same card
   * the restart dialog shows, it arrives with the dialog, and it stays.
   *
   * Read-only. No buttons: it informs, and the dialog's own button still does
   * the actual gating.
   */
  function showDialogBanner() {
    let tries = 0;
    const attach = () => {
      const host = openModalHost();
      // Wait for the sheet, not just the dialog. On a phone the dialog is a
      // transparent full-height drawer and the sheet arrives a moment later;
      // attaching the instant the dialog exists put the card on the backdrop
      // above it, over the page.
      const slot = host && cardSlotOrHost(host, GRACE_TRIES - tries);
      if (!slot) {
        if (++tries < 24) setTimeout(attach, 150); // dialog still rendering
        return;
      }
      if (host.querySelector("." + BANNER_CLASS)) return; // already announced
      // a prompt already took the floor in this dialog: nothing to add
      if (host.querySelector(".rg-card")) return;
      try {
        modalStyle();
        const card = document.createElement("div");
        const scoped = document.createElement("style");
        scoped.textContent = MODAL_CSS;
        const alert = customElements.get("ha-alert")
          ? document.createElement("ha-alert")
          : null;
        if (alert) alert.className = "rg-alert";
        const head = document.createElement("div");
        head.className = "rg-head";
        const body = document.createElement("div");
        body.className = "rg-body";
        card.append(scoped, ...(alert ? [alert] : [head, body]));

        let timer = null;
        const stop = () => {
          if (timer) clearInterval(timer);
          card.remove();
        };
        const paint = () => {
          if (!card.isConnected || !host.open) return stop();
          const view = describeState(guardInfo(), false);
          if (!view) return stop();
          card.className =
            "rg-card rg-inline " + BANNER_CLASS + " " + view.type +
            (alert ? " rg-hasalert" : "");
          if (alert) {
            alert.setAttribute("alert-type", view.type);
            alert.setAttribute("title", view.title);
            alert.innerHTML = view.body;
          } else {
            head.textContent = view.title;
            body.innerHTML = view.body;
          }
          // The rows carry the entity id wherever they are drawn, so the only
          // thing that made them tappable in the restart dialog and dead
          // everywhere else was nobody listening here.
          bindTaps(alert || body);
        };

        slot.prepend(card);
        paint();
        host.addEventListener("close", stop);
        // same timing rule as everything else here: ha-alert has not rendered
        // on this tick, so judge whether it landed a couple of frames later
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (!card.isConnected) return;
            const rect = card.getBoundingClientRect();
            // a banner is only ever informational: if the dialog gives it no
            // room, drop it rather than floating it loose on the page
            if (rect.height < 20 || rect.width < 40) stop();
          })
        );
        timer = setInterval(paint, TICK_MS);
      } catch (err) {
        /* a banner is never worth breaking a repair over */
      }
    };
    attach();
  }

  /**
   * The entity a more-info dialog is currently showing, or "".
   *
   * The dialog element publishes it, so there is nothing to infer from the
   * rendered contents - which is just as well, because those live several
   * shadow roots deep and change shape between releases.
   */
  function openMoreInfoEntity() {
    let found = "";
    const walk = (node, depth) => {
      if (found || depth > 8) return;
      for (const el of node.querySelectorAll("*")) {
        if (el.tagName.toLowerCase() === "ha-more-info-dialog") {
          found = String(el._entityId || el.entityId || "");
          return;
        }
        if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
      }
    };
    try {
      walk(document, 0);
    } catch (err) {
      /* a banner is never worth breaking the page over */
    }
    return found;
  }

  /*
   * Some update dialogs are a restart waiting to happen. Most are not.
   *
   * Core and Supervisor restart themselves when the install finishes, so those
   * get the verdict the moment the dialog opens - not after Update is pressed,
   * which is too late to be useful.
   *
   * Everything else installs and stops there. An add-on, a HACS integration, a
   * Lovelace card, even the Operating System: the new version is staged and
   * Home Assistant keeps running until you restart it yourself. Nothing is
   * interrupted, so there is nothing to warn about - and a banner on those
   * dialogs is worse than useless, because it appears so often that the one on
   * a dialog that *does* restart stops being read. The restart you then do by
   * hand is guarded in its own right, which is where the warning belongs.
   *
   * Same test the interception uses, so the banner appears exactly where the
   * guard would actually step in. The two cannot drift apart.
   *
   * And only when there is something to install: an entity already up to date
   * leads nowhere.
   */
  function watchUpdateDialogs() {
    setInterval(() => {
      const entityId = openMoreInfoEntity();
      if (!entityId.startsWith("update.")) return;
      const hass = root() && root().hass;
      const state = hass && hass.states[entityId];
      if (!state || state.state !== "on") return;
      if (!isCoreUpdate(entityId)) return;
      showDialogBanner(); // no-ops if one is already in this dialog
    }, TICK_MS);
  }

  async function noteFixFlow(path, parameters, result) {
    if (!/^repairs\/issues\/fix\/?$/.test(String(path || ""))) return;
    const flowId = result && result.flow_id;
    if (!flowId) return;
    if (!(await issueIsRestarty(parameters || {}))) return;
    restartFlows.add(flowId);
    if (restartFlows.size > 32) {
      restartFlows.delete(restartFlows.values().next().value);
    }
    showDialogBanner(); // say it now, not after they commit
  }

  function classifyApi(method, path) {
    if (String(method || "").toLowerCase() !== "post") return null;
    const match = /^repairs\/issues\/fix\/(.+)$/.exec(String(path || ""));
    return match && restartFlows.has(match[1]) ? getActions().restart : null;
  }

  // ------------------------------------------------------------ confirm box
  const MODAL_STYLE_ID = "restart-guard-modal-style";

  const MODAL_CSS = `
      /*
       * Home Assistant's own dialogs are native <dialog showModal()> elements,
       * which live in the browser's top layer: no z-index can get above them,
       * and everything outside them is inert, so a plain overlay would render
       * behind an open dialog and could not even be clicked. Being a modal
       * <dialog> ourselves is the only way over the top of one - the top layer
       * stacks by the order things were opened, and we open last.
       */
      .rg-modal {
        border: none; padding: 0; background: transparent; overflow: visible;
        width: calc(100% - 32px); max-width: 520px; max-height: none;
      }
      .rg-modal::backdrop { background: rgba(0, 0, 0, 0.55); }
      /* fallback for anything without native modal dialogs */
      .rg-overlay {
        position: fixed; inset: 0; z-index: 2147483000;
        display: flex; align-items: center; justify-content: center;
        background: rgba(0, 0, 0, 0.55); padding: 16px;
      }
      .rg-card {
        width: 100%; max-width: 520px; box-sizing: border-box;
        padding: 20px 24px 12px;
        border-radius: var(--ha-card-border-radius, 12px);
        background: var(--card-background-color, #fff);
        color: var(--primary-text-color, #212121);
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
        font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif);
      }
      .rg-card .rg-head {
        font-size: 20px; font-weight: 600; margin-bottom: 10px; line-height: 1.3;
      }
      .rg-card.error .rg-head { color: var(--error-color, #db4437); }
      .rg-card.success .rg-head { color: var(--success-color, #43a047); }
      .rg-card .rg-body {
        font-size: 14px; line-height: 1.55; max-height: 50vh; overflow: auto;
      }
      .rg-card .rg-line { display: block; }
      .rg-card .rg-hint { display: block; margin-top: 8px; opacity: 0.75; }
      ${ROW_CSS}
      /*
       * ha-alert variant: the box the restart dialog uses, so every surface
       * looks the same. It carries its own padding and colour, so the card
       * only has to stop adding its own on top.
       */
      .rg-card .rg-alert { display: block; }
      .rg-card .rg-alert .rg-line { display: block; }
      .rg-card .rg-alert .rg-hint { display: block; margin-top: 8px; opacity: 0.75; }
      .rg-actions {
        display: flex; justify-content: flex-end; gap: 8px;
        margin: 18px -8px 0;
      }
      /*
       * !important is not decoration here: inline, these buttons live inside
       * somebody else's shadow root, whose own button rules apply to them and
       * would otherwise decide how they look - or make them unreadable.
       */
      .rg-card .rg-btn {
        appearance: none !important; cursor: pointer !important;
        border: none !important; box-shadow: none !important;
        background: none !important; border-radius: 4px !important;
        margin: 0 !important; padding: 10px 12px !important;
        min-width: 0 !important; width: auto !important; height: auto !important;
        font: inherit !important; font-size: 14px !important;
        font-weight: 500 !important; letter-spacing: 0.02em !important;
        line-height: 1.2 !important; text-transform: uppercase !important;
        color: var(--primary-color, #03a9f4) !important;
      }
      .rg-card .rg-btn:hover {
        background: rgba(127, 127, 127, 0.14) !important;
      }
      .rg-card .rg-btn.danger { color: var(--error-color, #db4437) !important; }

      /*
       * Inline variant: the same card, dropped into a dialog Home Assistant
       * already has open, so there is one dialog to read instead of two.
       */
      .rg-card.rg-inline {
        width: auto; max-width: none; box-shadow: none;
        margin: 0 0 4px; padding: 12px 16px;
        border-radius: 8px; border: 1px solid transparent;
        /*
         * A full-screen dialog - which is what Home Assistant uses on a phone -
         * is a flex column whose children are sized to fill the height, and a
         * prepended child with nothing pinning it is simply shrunk away to
         * nothing. That is exactly how this went missing on mobile while
         * working on a desktop, where the dialog is only as tall as it needs.
         */
        flex: 0 0 auto !important;
        align-self: stretch !important;
        order: -1 !important;
        box-sizing: border-box !important;
        position: relative !important;
        z-index: 1 !important;
        max-height: 60vh; overflow: auto;
      }
      /*
       * The tinted card is the *fallback* look, for when ha-alert is missing.
       * With ha-alert the alert already is the coloured box, and tinting the
       * card as well stacks two of them - the buttons end up sitting on the
       * tint, and inline it reads as a separate panel bolted above the dialog
       * instead of a banner inside it.
       */
      .rg-card.rg-inline.error:not(.rg-hasalert) {
        background: rgba(219, 68, 55, 0.12); border-color: rgba(219, 68, 55, 0.55);
      }
      .rg-card.rg-inline.success:not(.rg-hasalert) {
        background: rgba(67, 160, 71, 0.12); border-color: rgba(67, 160, 71, 0.45);
      }
      /*
       * Inline with an alert: no chrome at all, so it looks exactly like the
       * banner in the 3-dot restart dialog - one box, on the host's surface.
       *
       * The gutter matters. With no padding the alert runs to the dialog's own
       * edges, which looks like a torn-off strip rather than part of the
       * dialog, and the negative margin on the button row then pushes the
       * content wider than the box and raises a horizontal scrollbar. 16px
       * matches the inset the banner uses in the 3-dot dialog.
       */
      .rg-card.rg-inline.rg-hasalert {
        background: none !important;
        border: none !important;
        box-shadow: none !important;
        padding: 16px 16px 8px !important;
        margin: 0 !important;
        overflow-x: hidden !important;
      }
      /*
       * Standing alone, the card keeps its opaque surface: ha-alert paints a
       * translucent tint, and over our own backdrop that would go muddy.
       */
      .rg-card.rg-hasalert:not(.rg-inline) { padding: 12px 12px 4px; }
      .rg-card.rg-inline .rg-head { font-size: 16px; margin-bottom: 6px; }
      .rg-card.rg-inline .rg-body { font-size: 13px; max-height: 40vh; }
      .rg-card.rg-inline .rg-actions { margin-top: 10px; }
    `;

  function modalStyle() {
    if (document.getElementById(MODAL_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = MODAL_STYLE_ID;
    style.textContent = MODAL_CSS;
    document.head.appendChild(style);
  }

  /*
   * The topmost dialog Home Assistant currently has open, searching through
   * shadow roots. Native modal dialogs only: those are the ones that would
   * otherwise cover us, and they are the ones worth living inside.
   */
  function openModalHost() {
    const found = [];
    const walk = (node) => {
      let dialogs;
      try {
        dialogs = node.querySelectorAll("dialog");
      } catch (err) {
        return;
      }
      for (const dialog of dialogs) {
        // never treat one of our own dialogs as a host: a prompt would nest
        // inside the previous prompt, and a banner would land in one too
        if (dialog.classList && dialog.classList.contains("rg-modal")) continue;
        const modal = dialog.matches ? dialog.matches(":modal") : dialog.open;
        if (dialog.open && modal) found.push(dialog);
      }
      for (const el of node.querySelectorAll("*")) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    try {
      walk(document);
    } catch (err) {
      return null;
    }
    return found.length ? found[found.length - 1] : null;
  }

  /*
   * The host dialog's own close control - the X in its header.
   *
   * Cancelling has to dismiss the whole dialog, not just our card. The call we
   * refuse is the one that dialog was waiting on, so leaving it open reports an
   * error for a request the user deliberately cancelled. Clicking the X lets
   * Home Assistant tear the flow down the way it expects; calling close() on
   * the native <dialog> skips that and can leave the flow dangling.
   *
   * The X is not a descendant of the native <dialog> - it is slotted light DOM
   * belonging to an ancestor component - so this climbs out through the shadow
   * roots and checks each level.
   */
  function hostCloseControl(node) {
    const seen = new Set();
    let current = node;
    for (let hop = 0; hop < 8 && current; hop++) {
      const rootNode = current.getRootNode && current.getRootNode();
      const host = rootNode && rootNode.host;
      if (!host || seen.has(host)) break;
      seen.add(host);
      // do not climb out of the dialog and start clicking the app's own chrome
      if (host.tagName && host.tagName.toLowerCase() === "home-assistant") break;
      const scope = host.shadowRoot;
      if (scope) {
        const candidates = scope.querySelectorAll(
          '[dialogaction="close"], ha-icon-button, mwc-icon-button, button'
        );
        for (const el of candidates) {
          const box = el.getBoundingClientRect();
          // ha-dialog carries a zero-sized icon button that is not the X
          if (box.width < 8 || box.height < 8) continue;
          if (el.getAttribute("dialogaction") === "close") return el;
          const own = (
            el.getAttribute("aria-label") || el.getAttribute("label") || ""
          ).toLowerCase();
          if (own.includes("close")) return el;
          const inner =
            el.shadowRoot && el.shadowRoot.querySelector("[aria-label]");
          const label = inner
            ? (inner.getAttribute("aria-label") || "").toLowerCase()
            : "";
          if (label.includes("close")) return el;
        }
      }
      current = host;
    }
    return null;
  }

  /** Close the dialog we are living inside. True if its own X was used. */
  function dismissHost(nativeDialog) {
    try {
      const control = hostCloseControl(nativeDialog);
      if (control) {
        control.click();
        return true;
      }
    } catch (err) {
      /* fall through to the blunt instrument */
    }
    try {
      if (nativeDialog && nativeDialog.open) nativeDialog.close();
    } catch (err) {
      /* nothing else to try */
    }
    return false;
  }

  /*
   * One question on screen at a time.
   *
   * Home Assistant's own button stays live while the prompt is up, so pressing
   * it again asked the same question a second time and stacked a second card
   * on top of the first. Every press after that added another, and each one
   * had to be dismissed separately.
   *
   * A repeat press about the same kind of action gets handed the question
   * that is already open, so it waits on the same answer instead of asking
   * again. Scoped by action kind, because a restart and a core update are two
   * different decisions and answering one must not answer the other.
   */
  let asking = { key: null, promise: null };

  function showConfirm(action) {
    const key = (action && action.key) || "restart";
    if (asking.promise && asking.key === key) return asking.promise;

    const promise = askConfirm(action);
    asking = { key: key, promise: promise };
    const clear = () => {
      if (asking.promise === promise) asking = { key: null, promise: null };
    };
    promise.then(clear, clear);
    return promise;
  }

  /** Resolves true to let the action through, false to cancel it. */
  function askConfirm(action) {
    return new Promise((resolve) => {
      modalStyle();

      const card = document.createElement("div");
      card.className = "rg-card error";
      // Same green/red box as the restart dialog banner: ha-alert, with its
      // own colours, icon and dark-mode handling. The hand-styled head/body is
      // only the fallback for when ha-alert is not registered.
      const alert = customElements.get("ha-alert")
        ? document.createElement("ha-alert")
        : null;
      if (alert) {
        alert.className = "rg-alert";
        // marks the card as "the alert is the box", so the stylesheet knows not
        // to paint a second one behind it
        card.classList.add("rg-hasalert");
      }
      const head = document.createElement("div");
      head.className = "rg-head";
      const body = document.createElement("div");
      body.className = "rg-body";
      const actions = document.createElement("div");
      actions.className = "rg-actions";
      const cancel = document.createElement("button");
      // type matters: a button defaults to submit, and inline these live inside
      // Home Assistant's own dialog - often inside its <form> - where a submit
      // would post that form or close the dialog out from under us
      cancel.type = "button";
      cancel.className = "rg-btn";
      cancel.textContent = isEs() ? "Cancelar" : "Cancel";
      const go = document.createElement("button");
      go.type = "button";
      go.className = "rg-btn danger";
      go.textContent = action.confirm;
      actions.append(cancel, go);
      card.append(...(alert ? [alert] : [head, body]), actions);

      // a dialog Home Assistant already has open usually lives in a shadow
      // root, where a stylesheet in document.head cannot reach: carry a copy in
      const scoped = document.createElement("style");
      scoped.textContent = MODAL_CSS;
      card.prepend(scoped);

      let host = openModalHost(); // null once we are standing on our own
      // standAlone() clears `host`; this keeps the dialog we were placed in, so
      // cancel can still close it
      const hostDialog = host;
      let overlay = null;
      let native = false;
      let timer = null;
      let done = false;

      const close = (allow) => {
        if (done) return;
        done = true;
        // an approval given here is what the grace period carries downstream:
        // set it nowhere else, or an unguarded call would open a blind window
        if (allow) allowOnce(action);
        if (timer) clearInterval(timer);
        document.removeEventListener("keydown", onKey, true);
        if (overlay) {
          if (native && overlay.open) overlay.close();
          overlay.remove();
        } else {
          card.remove();
          // Cancelling inside somebody else's dialog: shut that dialog too.
          // The call it was waiting on is the one we just refused, so leaving
          // it open would surface an error for a deliberate cancellation.
          if (!allow && hostDialog) dismissHost(hostDialog);
        }
        resolve(allow);
      };

      const onKey = (event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          close(false);
        }
      };

      const paint = () => {
        // the host dialog closed under us (X, Escape): treat that as a cancel,
        // or the call that is waiting on this promise would hang forever
        if (host && (!card.isConnected || !host.open)) {
          close(false);
          return;
        }
        const view = describeState(guardInfo(), false);
        if (!view) {
          // sensor vanished mid-prompt: nothing left to warn about
          close(true);
          return;
        }
        card.className =
          "rg-card " + view.type + (host ? " rg-inline" : "") +
          (alert ? " rg-hasalert" : "");
        const html =
          view.body +
          (action.note ? `<span class="rg-hint">${esc(action.note)}</span>` : "");
        if (alert) {
          alert.setAttribute("alert-type", view.type);
          alert.setAttribute("title", view.title);
          alert.innerHTML = html;
        } else {
          head.textContent = view.title;
          body.innerHTML = html;
        }
        // tapping a row here is not an answer to the question, so treat
        // going to look at something as declining the restart
        (alert || body).__rgOnLeave = () => close(false);
        bindTaps(alert || body);
        // once it is clear, this stops being an override and becomes a go-ahead
        go.textContent = view.type === "error" ? action.confirm : action.proceed;
        go.classList.toggle("danger", view.type === "error");
      };

      /** Put the card in a modal dialog of our own, above everything. */
      const standAlone = () => {
        host = null; // stops the host-closed check, and the inline styling
        native =
          typeof HTMLDialogElement !== "undefined" &&
          typeof HTMLDialogElement.prototype.showModal === "function";
        overlay = document.createElement(native ? "dialog" : "div");
        overlay.className = native ? "rg-modal" : "rg-overlay";
        overlay.appendChild(card);
        overlay.addEventListener("click", (event) => {
          if (event.target === overlay) close(false); // the backdrop
        });
        if (native) {
          // Escape on a native dialog: keep the cancel, drop the default close
          overlay.addEventListener("cancel", (event) => {
            event.preventDefault();
            close(false);
          });
        } else {
          document.addEventListener("keydown", onKey, true);
        }
        document.body.appendChild(overlay);
        if (native) overlay.showModal();
        paint();
      };

      /*
       * Whether the card we just placed actually came out on screen. A host
       * dialog decides its own layout, and some give a prepended child no room
       * at all - a full-screen mobile dialog is a flex column whose children
       * fill the height, and ours gets squeezed to nothing. A card nobody can
       * see is worse than a second dialog, because the restart just hangs.
       */
      const MIN_USABLE_HEIGHT = 60; // a real card is 100-200px; a squeezed one ~26
      const landed = () => {
        const rect = card.getBoundingClientRect();
        return (
          rect.height > MIN_USABLE_HEIGHT &&
          rect.width > 40 &&
          rect.bottom > 0 &&
          rect.top < (window.innerHeight || document.documentElement.clientHeight)
        );
      };

      cancel.addEventListener("click", () => close(false));
      go.addEventListener("click", () => close(true));

      if (host) {
        host.addEventListener("close", () => {
          if (host) close(false); // ignored once we have moved out on our own
        });
        // place first, then paint: paint() reads whether the card is still in
        // the document, and an unplaced card looks exactly like a closed host
        // the banner has said its piece; the prompt takes over from here
        const banner = host.querySelector("." + BANNER_CLASS);
        if (banner) banner.remove();
        (cardSlot(host) || host).prepend(card);
        paint();
        // Same timing trap as the note: when ha-alert carries the content, all
        // that measures on this tick is the button row - under the threshold -
        // so an immediate check would throw the card out of a dialog that was
        // hosting it perfectly well. Let it render, then judge.
        const settle = () => {
          if (done || !card.isConnected || overlay) return;
          if (!landed()) {
            card.remove();
            standAlone();
          }
        };
        requestAnimationFrame(() => requestAnimationFrame(settle));
      } else {
        standAlone();
      }

      if (!done) {
        cancel.focus();
        card.scrollIntoView({ block: "nearest" });
        timer = setInterval(paint, TICK_MS);
      }
    });
  }

  function sleep(ms) {
    return new Promise((done) => setTimeout(done, ms));
  }

  /** True to go ahead. Asks only when the guard actually has a warning. */
  async function shouldProceed(action) {
    let info = guardInfo();
    if (!info || info.missing) {
      allowOnce(action, HANDOFF_MS); // decided: the layer below must not re-ask
      return true; // no sensor: never in the way
    }

    // the sensor only polls every 30 s, so get a fresh answer before deciding
    try {
      const hass = root() && root().hass;
      const call = (hass && hass.__rgCallService) || (hass && hass.callService);
      if (call && info.entityId) {
        await call("homeassistant", "update_entity", { entity_id: info.entityId });
        await sleep(400); // let the new state land in hass.states
      }
    } catch (err) {
      /* stale data is still data */
    }

    info = guardInfo();
    if (!info || info.missing) {
      allowOnce(action, HANDOFF_MS);
      return true;
    }
    if (!info.warn) {
      // Say so, in whatever dialog is open. This is what replaced the floating
      // strip: no prompt at all would mean both "checked, nothing at risk" and
      // "the guard never ran", which is exactly the doubt it exists to remove.
      showDialogBanner();
      // One action is one decision. Without this the same restart is judged
      // again on its way down to the websocket, and says so a second time.
      allowOnce(action, HANDOFF_MS);
      return true;
    }
    return showConfirm(action);
  }

  function cancelError(action) {
    const err = new Error(action.cancelled);
    err.code = "restart_guard_cancelled";
    return err;
  }

  // ------------------------------------------------------------- patching
  function patchHass() {
    const hass = root() && root().hass;
    if (!hass) return;

    // Service calls: homeassistant.restart, update.install, hassio.host_*.
    // hass is rebuilt by spreading the old object, so the wrapper survives.
    if (typeof hass.callService === "function" && !hass.__rgCallService) {
      const original = hass.callService.bind(hass);
      try {
        hass.callService = async function (domain, service, data, target, ...rest) {
          const action = classifyService(domain, service, data, target);
          if (action && !bypassed(action)) {
            if (!(await shouldProceed(action))) throw cancelError(action);
          }
          return original(domain, service, data, target, ...rest);
        };
        hass.__rgCallService = original;
      } catch (err) {
        /* hass not writable on this core version: the other hooks still apply */
      }
    }

    // Supervisor endpoints, and any service call that skips hass.callService.
    const conn = hass.connection;
    if (conn && typeof conn.sendMessagePromise === "function" && !conn.__rgPatched) {
      const original = conn.sendMessagePromise.bind(conn);
      try {
        conn.sendMessagePromise = async function (message, ...rest) {
          const action = classifyMessage(message);
          if (action && !bypassed(action)) {
            if (!(await shouldProceed(action))) throw cancelError(action);
          }
          return original(message, ...rest);
        };
        conn.__rgPatched = true;
      } catch (err) {
        /* leave the connection alone */
      }
    }

    // Repair fix flows, which restart from the backend.
    if (typeof hass.callApi === "function" && !hass.__rgCallApi) {
      const original = hass.callApi.bind(hass);
      try {
        hass.callApi = async function (method, path, parameters, ...rest) {
          const action = classifyApi(method, path);
          if (action && !bypassed(action)) {
            if (!(await shouldProceed(action))) throw cancelError(action);
          }
          const result = await original(method, path, parameters, ...rest);
          try {
            await noteFixFlow(path, parameters, result);
          } catch (err) {
            /* never let bookkeeping break a real call */
          }
          return result;
        };
        hass.__rgCallApi = original;
      } catch (err) {
        /* same as above */
      }
    }
  }

  // ---------------------------------------------------------- file editor
  /*
   * The File editor add-on (HASS Configurator) has its own "Restart" dialog,
   * and it is invisible to everything above: the add-on runs in an ingress
   * iframe, and its YES button calls the add-on's own `restart()`, which asks
   * the add-on's *backend* to restart Home Assistant. No service call, no
   * websocket message and no REST call ever leaves this frontend.
   *
   * What makes it reachable is that ingress serves the add-on from Home
   * Assistant's own origin, so the iframe's window is ours to look into. So
   * the same two things the native dialog gets are done there directly:
   *
   *   - the verdict card, inside the add-on's restart dialog while it is open;
   *   - `restart()` wrapped, so YES goes through the same confirm prompt as
   *     every other guarded restart when something is due or running.
   *
   * Recognised by what it has (a `#modal_restart` dialog and a global
   * `restart` function), not by an add-on slug, which differs per install.
   * Anything that does not look exactly like that is left alone.
   */
  const EDITOR_CARD = "rg-editor-card";
  const EDITOR_CSS = `
    .${EDITOR_CARD} {
      display: block; margin: 0 0 16px; padding: 12px 16px;
      border-radius: 10px; border: 1px solid transparent;
      font-size: 14px; line-height: 1.5; color: inherit;
    }
    .${EDITOR_CARD}.error {
      background: rgba(219, 68, 55, 0.12); border-color: rgba(219, 68, 55, 0.6);
    }
    .${EDITOR_CARD}.success {
      background: rgba(67, 160, 71, 0.12); border-color: rgba(67, 160, 71, 0.45);
    }
    .${EDITOR_CARD} .rg-title { display: block; font-weight: 700; margin-bottom: 4px; }
    .${EDITOR_CARD} .rg-line { display: block; }
    .${EDITOR_CARD} .rg-hint { display: block; margin-top: 6px; opacity: 0.75; }
    ${ROW_CSS}
  `;

  /** Every iframe in the app, through the shadow roots it is buried in. */
  function appIframes() {
    const found = [];
    const walk = (scope, depth) => {
      if (!scope || depth > 12) return;
      for (const frame of scope.querySelectorAll("iframe")) found.push(frame);
      for (const el of scope.querySelectorAll("*")) {
        if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
      }
    };
    const el = root();
    walk(el && el.shadowRoot, 0);
    return found;
  }

  /** The add-on's window, if this iframe is a same-origin File editor. */
  function editorWindow(frame) {
    try {
      const win = frame.contentWindow;
      const doc = win && win.document; // throws for a cross-origin frame
      if (!doc || typeof win.restart !== "function") return null;
      return doc.getElementById("modal_restart") ? win : null;
    } catch (err) {
      return null;
    }
  }

  function editorToast(win, text) {
    try {
      const toast =
        (win.Materialize && win.Materialize.toast) || (win.M && win.M.toast);
      if (!toast) return;
      if (win.Materialize) win.Materialize.toast(text, 4000);
      else win.M.toast({ html: text, displayLength: 4000 });
    } catch (err) {
      /* a missing toast is not worth an error */
    }
  }

  function editorModalOpen(modal) {
    try {
      const view = modal.ownerDocument.defaultView;
      const style = view.getComputedStyle(modal);
      return style.display !== "none" && style.visibility !== "hidden";
    } catch (err) {
      return false;
    }
  }

  /** Wrap the add-on's restart(), once per page load of the add-on. */
  function guardEditorRestart(win) {
    if (win.restart.__rgWrapped) return;
    const original = win.restart;
    const wrapped = function (...args) {
      const self = this;
      const restartAction = getActions().restart;
      shouldProceed(restartAction).then(
        (go) => {
          if (go) return original.apply(self, args);
          editorToast(win, restartAction.cancelled);
          return undefined;
        },
        // the guard failing is never a reason to refuse a restart
        () => original.apply(self, args)
      );
    };
    wrapped.__rgWrapped = true;
    try {
      win.restart = wrapped;
    } catch (err) {
      /* not writable: the add-on keeps its own behaviour */
    }
  }

  /** Keep the verdict card in the add-on's restart dialog while it is open. */
  function decorateEditorDialog(win) {
    const doc = win.document;
    const modal = doc.getElementById("modal_restart");
    if (!modal) return;

    const open = editorModalOpen(modal);
    let card = modal.querySelector("." + EDITOR_CARD);

    if (!open) {
      if (card) card.remove();
      modal.__rgSeenOpen = false;
      return;
    }
    if (!modal.__rgSeenOpen) {
      // just opened: ask for a fresh answer rather than one up to 30 s old
      modal.__rgSeenOpen = true;
      const info = guardInfo();
      if (info && info.entityId) forceRefresh(info.entityId);
    }

    const view = describeState(guardInfo(), false);
    if (!view) {
      if (card) card.remove();
      return;
    }

    if (!doc.getElementById("rg-editor-style")) {
      const style = doc.createElement("style");
      style.id = "rg-editor-style";
      style.textContent = EDITOR_CSS;
      (doc.head || doc.documentElement).appendChild(style);
    }
    if (!card) {
      card = doc.createElement("div");
      card.className = EDITOR_CARD;
      // leaving to look at a row closes the add-on's dialog behind us
      card.__rgOnLeave = () => {
        try {
          if (win.jQuery) win.jQuery(modal).modal("close");
        } catch (err) {
          /* it can stay open; the more-info dialog sits above it anyway */
        }
      };
      bindTaps(card);
      const content = modal.querySelector(".modal-content") || modal;
      const heading = content.querySelector("h4, h5");
      if (heading) heading.after(card);
      else content.prepend(card);
    }

    const key = signature(view);
    if (card.__rgKey === key) return;
    card.__rgKey = key;
    card.className = EDITOR_CARD + " " + view.type;
    card.innerHTML =
      `<span class="rg-title">${
        view.type === "error" ? "&#9888;&#65039; " : "&#10003; "
      }${esc(view.title)}</span>` + view.body;
  }

  function watchFileEditor() {
    // Finding iframes means walking every shadow root in the app, so that is
    // done every few seconds; repainting the dialog of one we already found is
    // cheap and runs on the normal tick so the countdown stays live.
    const RESCAN_EVERY = 4; // ticks, ~3 s
    let frames = [];
    let ticks = 0;
    const scan = () => {
      try {
        if (ticks++ % RESCAN_EVERY === 0) frames = appIframes();
        for (const frame of frames) {
          if (!frame.isConnected) continue;
          const win = editorWindow(frame);
          if (!win) continue;
          // the add-on reloads its page on navigation, which brings back an
          // unwrapped restart(): checked on every tick, so it is re-wrapped
          guardEditorRestart(win);
          decorateEditorDialog(win);
        }
      } catch (err) {
        /* never let the add-on hook disturb the rest */
      }
    };
    setInterval(scan, TICK_MS);
    scan();
  }

  // ------------------------------------------------------- open detection
  /** The dialog body. Only present while the dialog is actually open. */
  function contentEl(host) {
    return host.shadowRoot ? host.shadowRoot.querySelector(".content") : null;
  }

  function isOpen(host) {
    const content = contentEl(host);
    return !!content && content.getBoundingClientRect().height > 0;
  }

  // ------------------------------------------------------------ managing
  function manage(host) {
    if (host.__rgManaged) return;
    host.__rgManaged = true;

    let parts = null;
    let armed = false;
    let wasOpen = false;
    let lastSig = null;

    const build = () => {
      const shadow = host.shadowRoot;
      if (!shadow) return false;
      const content = contentEl(host);
      if (!content) return false;

      // the dialog body is destroyed on close, so our nodes may be detached
      if (parts && parts.wrap && parts.wrap.isConnected) return true;
      const existing = shadow.querySelector("." + WRAP_CLASS);
      if (existing && existing.isConnected) {
        parts = {
          wrap: existing,
          alert: existing.querySelector("ha-alert"),
          box: existing.querySelector("." + CLASS),
        };
        return true;
      }

      if (!shadow.querySelector("." + CLASS + "-style")) {
        shadow.appendChild(styleTag());
      }

      // inset so it lines up with the rows below instead of going edge to edge
      const wrap = document.createElement("div");
      wrap.className = WRAP_CLASS;
      wrap.style.margin = "0 16px 8px";
      wrap.hidden = true;

      // ha-alert gives native colours, icons and dark-mode handling
      let alert = null;
      let box = null;
      if (customElements.get("ha-alert")) {
        alert = document.createElement("ha-alert");
        wrap.appendChild(alert);
      } else {
        box = document.createElement("div");
        box.className = CLASS;
        wrap.appendChild(box);
      }
      parts = { wrap: wrap, alert: alert, box: box };
      content.prepend(wrap);

      // one listener for the lifetime of this dialog body
      content.addEventListener(
        "click",
        (event) => {
          const row = event
            .composedPath()
            .find(
              (node) =>
                node.tagName &&
                node.tagName.toLowerCase() === "ha-list-item-button"
            );
          if (!row) return;
          const headline = (
            (row.querySelector('[slot="headline"]') || {}).textContent || ""
          ).trim();
          if (/quick reload/i.test(headline)) return; // reload interrupts nothing
          const info = guardInfo();
          if (!info || info.missing || !info.warn || armed) {
            // this banner has already had its say, so don't also stop the
            // service call it is about to make - but it vouches for a restart
            // only, never for an update that happens to follow it
            allowOnce(getActions().restart);
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          armed = true;
          lastSig = null; // force an immediate repaint
          tick();
          if (parts && parts.wrap) parts.wrap.scrollIntoView({ block: "nearest" });
        },
        true // capture: runs before the dialog's own handler
      );
      return true;
    };

    let refreshedAt = 0;

    const tick = () => {
      if (!host.isConnected) return;
      const open = isOpen(host);

      if (open && !wasOpen) {
        // freshly opened: forget any previous arming, ask for a fresh value
        armed = false;
        lastSig = null;
        refreshedAt = 0;
      }
      wasOpen = open;
      if (!open) return;

      // The sensor recomputes on its own half-minute poll, so a dialog left
      // sitting open would show a value up to that old - which is why closing
      // and reopening used to be the only way to see a change. Asking for a
      // recalculation while it is on screen keeps it honest; the cost is one
      // entity update, and only for as long as somebody is looking.
      const now = Date.now();
      if (now - refreshedAt > REFRESH_MS) {
        refreshedAt = now;
        const info = guardInfo();
        if (info && !info.missing) forceRefresh(info.entityId);
      }
      if (!build()) return;

      const view = describeState(guardInfo(), armed);
      const sig = signature(view);
      if (sig === lastSig) return; // nothing changed, leave the DOM alone
      lastSig = sig;
      apply(parts, view);
    };

    // instant: the dialog body being rebuilt means it just opened
    if (host.shadowRoot) {
      new MutationObserver(tick).observe(host.shadowRoot, { childList: true });
    }
    // steady: keeps the countdown live while the dialog sits open
    setInterval(tick, TICK_MS);
    tick();
  }

  // -------------------------------------------------------------- observe
  function attach() {
    const el = root();
    if (!el || !el.shadowRoot) return setTimeout(attach, 250);

    // hass is replaced on every reconnect, so keep checking the hooks are on
    patchHass();
    setInterval(patchHass, 2000);
    // an update dialog is a restart in waiting: give it the verdict on sight
    watchUpdateDialogs();
    // the File editor add-on restarts from its own backend, out of sight
    watchFileEditor();

    const existing = el.shadowRoot.querySelector(DIALOG_TAG);
    if (existing) manage(existing);

    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.tagName && node.tagName.toLowerCase() === DIALOG_TAG) {
            manage(node);
          }
        }
      }
    }).observe(el.shadowRoot, { childList: true });
  }

  attach();
  window.__restartGuardLoaded = true; // handy marker when debugging in DevTools
  window.__restartGuardBuild = "0.1.2"; // which build the browser actually has
})();
