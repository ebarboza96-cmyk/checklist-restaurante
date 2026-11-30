(function () {
  "use strict";
  var KEY = "inventario-restaurante-v1";
  var CHECK_KEY = "checklist-restaurante-v2";
  var BUY = "__comprar__";
  var SECS = window.INVENTARIO;
  var CFG = window.CHECKLIST_CONFIG || {};
  var isLocal = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  var DB = ((isLocal && new URLSearchParams(location.search).get("db")) || CFG.databaseURL || "").replace(/\/+$/, "");

  // Datos compartidos por el equipo:
  //   st/{seccion}/{id}     -> { q: cantidad, min, n: nombre, u: unidad, x: quitado, t: fecha del último conteo }
  //   custom/{seccion}/{id} -> { n, u, min }   (productos agregados desde la app)
  //   provs/{seccion}/{id}  -> nombre de un proveedor agregado a esa sección desde la app
  //   prov/{id}             -> (versión anterior) proveedor agregado sin sección: sale en todas
  // En "p" va el proveedor del producto ("-" = sin proveedor).
  var data = { st: {}, custom: {}, prov: {}, provs: {} };
  var ROOTS = ["st", "custom", "prov", "provs"];
  var BASE_PROV = window.PROVEEDORES || [];
  var NEW_PROV = "__nuevo__";
  var prov = "";            // filtro: "" todos · "-" sin proveedor · nombre
  var buyBy = "prov";       // la lista de compras se agrupa por proveedor o por sección
  var ui = { tab: SECS[0].id };
  var team = "";
  var queue = [];
  var filter = "todo";      // todo · bajo · sin
  var query = "";
  var editing = "";
  var online = false;
  var pendingRender = false;
  var es = null;

  /* ---------- utilidades ---------- */
  function hash(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === "text") n.textContent = attrs[k];
      else if (k === "class") n.className = attrs[k];
      else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] != null) n.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c) n.appendChild(c); });
    return n;
  }
  function $(id) { return document.getElementById(id); }
  function norm(s) { return String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, ""); }
  function num(v) {
    if (v === "" || v == null) return null;
    var n = parseFloat(String(v).replace(",", "."));
    return isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
  }
  function fmt(n) { return String(Math.round(n * 100) / 100).replace(".", ","); }
  function clean(s, max) { return String(s || "").replace(/\s+/g, " ").trim().slice(0, max); }

  function getAt(parts) {
    var node = data;
    for (var i = 0; i < parts.length; i++) {
      if (node == null || typeof node !== "object") return undefined;
      node = node[parts[i]];
    }
    return node;
  }
  function setAt(parts, v) {
    if (!parts.length) {
      v = v || {};
      data = { st: v.st || {}, custom: v.custom || {}, prov: v.prov || {}, provs: v.provs || {} };
      return;
    }
    var empty = v == null || (typeof v === "object" && !Object.keys(v).length);
    var node = data, stack = [], i;
    for (i = 0; i < parts.length - 1; i++) {
      var k = parts[i];
      if (node[k] == null || typeof node[k] !== "object") {
        if (empty) return;
        node[k] = {};
      }
      stack.push([node, k]);
      node = node[k];
    }
    var last = parts[parts.length - 1];
    if (empty) {
      delete node[last];
      for (i = stack.length - 1; i >= 0; i--) {
        if (Object.keys(stack[i][0][stack[i][1]]).length) break;
        delete stack[i][0][stack[i][1]];
      }
    } else node[last] = v;
    ROOTS.forEach(function (key) { if (!data[key]) data[key] = {}; });
  }
  function hasData() { return !!(Object.keys(data.st).length || Object.keys(data.custom).length || Object.keys(data.prov).length || Object.keys(data.provs).length); }

  /* ---------- guardado local ---------- */
  function saveLocal() {
    try { localStorage.setItem(KEY, JSON.stringify({ data: data, ui: ui, team: team, queue: queue })); } catch (e) {}
  }
  function loadLocal() {
    try {
      var s = JSON.parse(localStorage.getItem(KEY));
      if (s && s.data) {
        setAt([], s.data);
        ui = s.ui || ui;
        team = s.team || "";
        queue = s.queue || [];
      }
      if (!team) {   // mismo equipo que el checklist en este dispositivo
        var c = JSON.parse(localStorage.getItem(CHECK_KEY));
        if (c && c.team) team = c.team;
      }
    } catch (e) {}
  }

  /* ---------- sincronización (Firebase Realtime Database por REST) ---------- */
  // El inventario se guarda aparte del checklist: equipos/{código}inv
  function url(parts) {
    return DB + "/equipos/" + team + "inv" + (parts.length ? "/" + parts.map(encodeURIComponent).join("/") : "") + ".json";
  }
  function push(parts, v) {
    if (!DB || !team) return;
    fetch(url(parts), { method: "PUT", body: JSON.stringify(v == null ? null : v) })
      .then(function (r) { if (!r.ok) throw new Error(r.status); })
      .catch(function () {
        queue.push({ p: parts, v: v == null ? null : v });
        saveLocal();
        setOnline(false);
      });
  }
  function write(parts, v) {
    setAt(parts, v);
    saveLocal();
    push(parts, v);
  }
  function flushQueue() {
    var q = queue;
    queue = [];
    q.forEach(function (x) { setAt(x.p, x.v); push(x.p, x.v); });
  }
  function onRemote(e) {
    var m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    if (!m) return;
    var parts = m.path.split("/").filter(Boolean);
    if (e.type === "put") {
      if (!parts.length) {
        if (m.data == null) { if (hasData()) push([], data); }   // equipo nuevo: sube lo que ya había aquí
        else setAt([], m.data);
        flushQueue();
      } else setAt(parts, m.data);
    } else {
      Object.keys(m.data || {}).forEach(function (k) { setAt(parts.concat(k.split("/")), m.data[k]); });
    }
    saveLocal();
    requestRender();
  }
  function connect() {
    if (es) es.close();
    if (!DB || !team || !window.EventSource) return;
    es = new EventSource(url([]));
    es.addEventListener("put", onRemote);
    es.addEventListener("patch", onRemote);
    es.onopen = function () { setOnline(true); };
    es.onerror = function () { setOnline(false); };
  }
  function setOnline(v) {
    if (online === v) return;
    online = v;
    renderSync();
  }
  function teamLink() { return location.origin + location.pathname + location.search + "#equipo=" + team; }
  function readHashTeam() {
    var m = /equipo=([A-Za-z0-9]+)/.exec(location.hash);
    return m ? m[1] : "";
  }
  function newTeamCode() {
    var abc = "abcdefghijkmnpqrstuvwxyz23456789", out = "", buf = new Uint8Array(14);
    crypto.getRandomValues(buf);
    for (var i = 0; i < buf.length; i++) out += abc[buf[i] % abc.length];
    return out;
  }
  function renderSync() {
    var box = $("sync");
    box.textContent = "";
    box.className = "sync";
    $("checkLink").href = "index.html" + (team ? "#equipo=" + team : "");
    if (!DB) {
      box.appendChild(el("span", { text: "💾 Guardado solo en este dispositivo (todavía sin sincronización)." }));
      return;
    }
    if (!team) {
      box.appendChild(el("span", { text: "Sin equipo en este dispositivo. Si ya le pasaron un enlace, ábralo desde ese mensaje." }));
      box.appendChild(el("button", {
        class: "btn", type: "button", text: "Crear equipo nuevo",
        onclick: function () {
          team = newTeamCode();
          history.replaceState(null, "", "#equipo=" + team);
          saveLocal(); connect(); renderSync();
        }
      }));
      return;
    }
    box.className = "sync " + (online ? "on" : "off");
    box.appendChild(el("span", { text: online ? "● En vivo: todos los que tengan el enlace ven el mismo inventario." : "● Sin conexión: los cambios se envían al reconectar." }));
    box.appendChild(el("button", {
      class: "btn", type: "button", text: "Compartir enlace",
      onclick: function (e) { shareText(teamLink(), e.currentTarget, "Enlace copiado ✓", true); }
    }));
  }
  function shareText(text, btn, okMsg, isUrl) {
    if (navigator.share) { navigator.share(isUrl ? { title: document.title, url: text } : { text: text }).catch(function () {}); return; }
    copyText(text, btn, okMsg);
  }
  function copyText(text, btn, okMsg) {
    var label = btn.textContent;
    var done = function () { btn.textContent = okMsg; setTimeout(function () { btn.textContent = label; }, 2000); };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, function () { prompt("Copie este texto:", text); });
    else prompt("Copie este texto:", text);
  }

  /* ---------- modelo ---------- */
  function parseLine(line) {
    var p = line.split("|").map(function (x) { return x.trim(); });
    return { n: p[0], u: p[1] || "unidad", min: num(p[2]) || 0, p: p[3] || "" };
  }
  // Devuelve [{ title, items: [{ sec, id, custom, n, u, min, q, t }] }] sin los productos quitados
  function groupsOf(sec) {
    var st = data.st[sec.id] || {};
    function build(id, base, custom) {
      var s = st[id] || {};
      if (s.x) return null;
      return {
        sec: sec, id: id, custom: custom,
        n: s.n || base.n, u: s.u || base.u,
        min: s.min != null ? s.min : base.min,
        q: s.q != null ? s.q : null, t: s.t || 0,
        p: s.p ? (s.p === "-" ? "" : String(s.p)) : (base.p || "")
      };
    }
    var out = sec.groups.map(function (g) {
      return { title: g.title, items: g.items.map(function (line) { var b = parseLine(line); return build("i" + hash(b.n), b, false); }).filter(Boolean) };
    });
    var c = data.custom[sec.id] || {};
    var extra = Object.keys(c).map(function (id) {
      var b = c[id] || {};
      return build(id, { n: String(b.n || "Producto"), u: String(b.u || "unidad"), min: num(b.min) || 0, p: String(b.p || "") }, true);
    }).filter(Boolean);
    if (extra.length) out.push({ title: "Agregados", items: extra });
    return out;
  }
  function allItems(sec) {
    var out = [];
    groupsOf(sec).forEach(function (g) { out = out.concat(g.items); });
    return out;
  }
  function hiddenCount(sec) {
    var st = data.st[sec.id] || {}, n = 0;
    Object.keys(st).forEach(function (id) { if (st[id] && st[id].x) n++; });
    return n;
  }
  function status(it) {
    if (it.q == null) return "sin";
    if (it.q <= 0) return "out";
    if (it.q < it.min) return "low";
    return "ok";
  }
  var LABEL = { sin: "Sin contar", out: "Agotado", low: "Bajo", ok: "Bien" };
  function needsBuy(it) { var s = status(it); return s === "out" || s === "low"; }
  function isProd(sec) { return sec.kind === "prod"; }   // lo que se prepara en la cocina: no tiene proveedor ni se compra
  function patch(it, p) {
    var cur = {}, old = getAt(["st", it.sec.id, it.id]) || {}, k;
    for (k in old) cur[k] = old[k];
    for (k in p) cur[k] = p[k];
    for (k in cur) if (cur[k] == null || cur[k] === "" || cur[k] === false) delete cur[k];
    write(["st", it.sec.id, it.id], Object.keys(cur).length ? cur : null);
  }
  function setQty(it, q) { patch(it, { q: q, t: q == null ? null : Date.now() }); }
  // Proveedores de una sección: los que traen sus productos, los que ya se usan en ella y los agregados ahí.
  // Sin sección devuelve todos. Así en Verduras no sale la lista completa de abarrotes, y al revés.
  var provCache = {};
  function provNames(sec, extra) {
    var key = sec ? sec.id : "*";
    var out = provCache[key];
    if (!out) {
      out = [];
      (sec ? [sec] : SECS).forEach(function (s) {
        s.groups.forEach(function (g) { g.items.forEach(function (line) { out.push(parseLine(line).p); }); });
        allItems(s).forEach(function (it) { out.push(it.p); });
        var own = data.provs[s.id] || {};
        Object.keys(own).forEach(function (k) { out.push(String(own[k])); });
      });
      if (!sec) out = out.concat(BASE_PROV);
      Object.keys(data.prov).forEach(function (k) { out.push(String(data.prov[k])); });
      out = out.filter(function (n, i) { return n && out.indexOf(n) === i; });
      out.sort(function (a, b) { return a.localeCompare(b, "es"); });
      provCache[key] = out;
    }
    return extra && out.indexOf(extra) === -1 ? out.concat(extra) : out;
  }
  function addProv(sec, raw) {
    var n = clean(raw, 40);
    if (!n || n === "-") return "";
    // si ya existe en otra sección se usa el mismo nombre, para que la lista de compras los junte
    var same = provNames(null).filter(function (x) { return norm(x) === norm(n); })[0];
    if (same) n = same;
    if (provNames(sec).indexOf(n) === -1) { write(["provs", sec.id, "p" + hash(norm(n))], n); provCache = {}; }
    return n;
  }
  // Lista desplegable de proveedores, con la opción de crear uno nuevo
  function provSelect(sec, current, label, onpick) {
    var sel = el("select", { class: "owner" + (current ? " has" : ""), "aria-label": label });
    sel.appendChild(el("option", { value: "", text: "Sin proveedor" }));
    provNames(sec, current).forEach(function (n) { sel.appendChild(el("option", { value: n, text: n })); });
    sel.appendChild(el("option", { value: NEW_PROV, text: "＋ Nuevo proveedor…" }));
    sel.value = current || "";
    sel.addEventListener("change", function () {
      var v = sel.value;
      if (v === NEW_PROV) {
        v = addProv(sec, prompt("Nombre del proveedor de " + sec.name + ":"));
        if (!v) { sel.value = current || ""; return; }
        if (!Array.prototype.some.call(sel.options, function (o) { return o.value === v; })) sel.insertBefore(el("option", { value: v, text: v }), sel.lastChild);
        sel.value = v;
      }
      current = v;
      sel.className = "owner" + (v ? " has" : "");
      onpick(v);
    });
    return sel;
  }
  function totals() {
    var t = { all: 0, ok: 0, low: 0, out: 0, sin: 0 };
    SECS.forEach(function (sec) { allItems(sec).forEach(function (it) { t.all++; t[status(it)]++; }); });
    return t;
  }

  /* ---------- render ---------- */
  function requestRender() {
    var a = document.activeElement;
    if (a && a.matches && a.matches("#view input, #view select, #provSel")) { pendingRender = true; return; }
    render();
  }
  document.addEventListener("focusout", function () {
    if (pendingRender) { pendingRender = false; setTimeout(requestRender, 0); }
  });

  function renderTabs(t) {
    var nav = $("tabs");
    nav.textContent = "";
    function tab(id, name, low) {
      nav.appendChild(el("button", {
        class: "tab", type: "button", role: "tab", "aria-selected": String(id === ui.tab),
        onclick: function () { ui.tab = id; editing = ""; query = ""; prov = ""; $("search").value = ""; saveLocal(); render(); window.scrollTo(0, 0); var v = $("view"); v.classList.remove("enter"); void v.offsetWidth; v.classList.add("enter"); }
      }, [document.createTextNode(name), low ? el("small", { class: "low", text: String(low) }) : null]));
    }
    var toBuy = 0;
    SECS.forEach(function (sec) { if (!isProd(sec)) toBuy += allItems(sec).filter(needsBuy).length; });
    tab(BUY, "🛒 Por comprar", toBuy);
    SECS.forEach(function (sec) {
      tab(sec.id, sec.name, allItems(sec).filter(needsBuy).length);
    });
  }

  function renderSummary(t) {
    var box = $("stats");
    box.textContent = "";
    [["ok", "Bien", t.ok], ["low", "Bajos", t.low], ["out", "Agotados", t.out], ["sin", "Sin contar", t.sin]].forEach(function (s) {
      box.appendChild(el("div", { class: "stat " + s[0] }, [el("b", { text: String(s[2]) }), document.createTextNode(s[1])]));
    });
    var chips = $("filters");
    chips.textContent = "";
    renderProvFilter();
    if (ui.tab === BUY && !query) return;
    [["todo", "Todos"], ["bajo", "Bajos y agotados"], ["sin", "Sin contar"]].forEach(function (f) {
      chips.appendChild(el("button", {
        class: "chip", type: "button", "aria-pressed": String(filter === f[0]), text: f[1],
        onclick: function () { filter = f[0]; render(); }
      }));
    });
  }

  function currentSec() {
    if (query || ui.tab === BUY) return null;
    return SECS.filter(function (s) { return s.id === ui.tab; })[0] || null;
  }
  function renderProvFilter() {
    var sec = currentSec(), per = {}, none = 0;
    var sel = $("provSel");
    sel.hidden = !!(sec && isProd(sec));
    if (sel.hidden) { prov = ""; return; }
    (sec ? [sec] : SECS).forEach(function (s) {
      if (isProd(s)) return;
      allItems(s).forEach(function (it) { if (it.p) per[it.p] = (per[it.p] || 0) + 1; else none++; });
    });
    var list = provNames(sec);
    if (prov && prov !== "-" && list.indexOf(prov) === -1) prov = "";
    sel.textContent = "";
    sel.appendChild(el("option", { value: "", text: sec ? "Proveedores de " + sec.name : "Todos los proveedores" }));
    list.forEach(function (n) { sel.appendChild(el("option", { value: n, text: n + " (" + (per[n] || 0) + ")" })); });
    sel.appendChild(el("option", { value: "-", text: "Sin proveedor (" + none + ")" }));
    sel.value = prov;
    sel.className = "who" + (prov ? " has" : "");
  }

  function renderEdit(it) {
    var name = el("input", { type: "text", value: it.n, maxlength: "80" });
    var unit = el("input", { type: "text", value: it.u, maxlength: "20", list: "units" });
    var min = el("input", { type: "text", inputmode: "decimal", value: fmt(it.min) });
    var form = el("form", { class: "edit" }, [
      el("label", { class: "f-name" }, [document.createTextNode("Nombre"), name]),
      el("label", { class: "f-unit" }, [document.createTextNode("Unidad"), unit]),
      el("label", { class: "f-min" }, [document.createTextNode("Mínimo"), min]),
      el("button", { type: "submit", text: "Guardar" }),
      el("button", {
        type: "button", class: "danger", text: "Quitar producto",
        onclick: function () {
          if (!confirm("¿Quitar «" + it.n + "» del inventario" + (DB && team ? " para todo el equipo" : "") + "?")) return;
          editing = "";
          if (it.custom) { write(["custom", it.sec.id, it.id], null); write(["st", it.sec.id, it.id], null); }
          else write(["st", it.sec.id, it.id], { x: true });
          render();
        }
      })
    ]);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var n = clean(name.value, 80), u = clean(unit.value, 20), m = num(min.value);
      if (!n) { name.focus(); return; }
      editing = "";
      pendingRender = false;
      patch(it, { n: n, u: u || "unidad", min: m == null ? it.min : m });
      render();
    });
    return form;
  }

  function renderProd(it) {
    var s = status(it), key = it.sec.id + "/" + it.id;
    var li = el("li", { class: "prod s-" + s });
    var meta = "Mínimo: " + fmt(it.min) + " " + it.u;
    if (it.t) meta += " · contado el " + new Date(it.t).toLocaleDateString("es-CR", { day: "numeric", month: "short" });
    li.appendChild(el("div", { class: "prod-name" }, [
      document.createTextNode(it.n), el("span", { class: "prod-meta", text: meta }),
      isProd(it.sec) ? null : provSelect(it.sec, it.p, "Proveedor de " + it.n, function (v) { pendingRender = false; patch(it, { p: v || "-" }); render(); })
    ]));
    li.appendChild(el("span", { class: "pill", text: LABEL[s] }));

    var input = el("input", {
      type: "text", inputmode: "decimal", value: it.q == null ? "" : fmt(it.q), placeholder: "—",
      "aria-label": "Cantidad de " + it.n + " en " + it.u
    });
    input.addEventListener("focus", function () { input.select(); });
    input.addEventListener("change", function () { pendingRender = false; setQty(it, num(input.value)); render(); });
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") input.blur(); });
    function step(d) {
      return function () { setQty(it, Math.max(0, Math.round(((it.q || 0) + d) * 100) / 100)); render(); };
    }
    li.appendChild(el("div", { class: "side" }, [
      el("div", { class: "qty" }, [
        el("button", { type: "button", text: "−", "aria-label": "Restar 1 a " + it.n, onclick: step(-1) }),
        input,
        el("button", { type: "button", text: "+", "aria-label": "Sumar 1 a " + it.n, onclick: step(1) })
      ]),
      el("button", {
        class: "icon-btn", type: "button", text: "✎", title: "Cambiar nombre, unidad o mínimo", "aria-label": "Editar " + it.n,
        "aria-expanded": String(editing === key),
        onclick: function () { editing = editing === key ? "" : key; render(); }
      })
    ]));
    if (editing === key) li.appendChild(renderEdit(it));
    return li;
  }

  function renderAdd(sec) {
    var name = el("input", { type: "text", maxlength: "80", placeholder: isProd(sec) ? "Ej. Salsa BBQ de la casa" : "Ej. Chile panameño" });
    var unit = el("input", { type: "text", maxlength: "20", list: "units", placeholder: "kg" });
    var min = el("input", { type: "text", inputmode: "decimal", placeholder: "0" });
    var chosen = !isProd(sec) && prov && prov !== "-" ? prov : "";
    var form = el("form", { class: "addp" }, [
      el("label", { class: "f-name" }, [document.createTextNode("Agregar producto a " + sec.name), name]),
      el("label", { class: "f-unit" }, [document.createTextNode("Unidad"), unit]),
      el("label", { class: "f-min" }, [document.createTextNode("Mínimo"), min]),
      isProd(sec) ? null : el("label", { class: "f-prov" }, [document.createTextNode("Proveedor"), provSelect(sec, chosen, "Proveedor del producto nuevo", function (v) { chosen = v; })]),
      el("button", { type: "submit", text: "Agregar" })
    ]);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var n = clean(name.value, 80);
      if (!n) { name.focus(); return; }
      var dup = allItems(sec).some(function (it) { return norm(it.n) === norm(n); });
      if (dup) { alert("«" + n + "» ya está en " + sec.name + "."); return; }
      pendingRender = false;
      write(["custom", sec.id, "c" + hash(norm(n)) + Date.now().toString(36)], { n: n, u: clean(unit.value, 20) || "unidad", min: num(min.value) || 0, p: chosen || null });
      render();
    });
    return form;
  }

  function matches(it) {
    if (query && norm(it.n).indexOf(norm(query)) === -1) return false;
    if (prov && (prov === "-" ? it.p : it.p !== prov)) return false;
    if (filter === "bajo") return needsBuy(it);
    if (filter === "sin") return status(it) === "sin";
    return true;
  }

  function renderSection(root, sec, withExtras) {
    var card = el("div", { class: "sec" }), count = 0;
    groupsOf(sec).forEach(function (g) {
      var its = g.items.filter(matches);
      if (!its.length) return;
      count += its.length;
      card.appendChild(el("h3", { class: "sub", text: (withExtras ? "" : sec.name + " · ") + g.title + " (" + its.length + ")" }));
      var ul = el("ul", { class: "items" });
      its.forEach(function (it) { ul.appendChild(renderProd(it)); });
      card.appendChild(ul);
    });
    if (!count && !withExtras) return 0;
    if (!count) card.appendChild(el("p", { class: "empty", text: filter === "bajo" ? "Nada bajo ni agotado en esta sección. 👍" : filter === "sin" ? "Ya está todo contado en esta sección. 👍" : "No hay productos en esta sección." }));
    if (withExtras) {
      card.appendChild(renderAdd(sec));
      var h = hiddenCount(sec);
      if (h) {
        card.appendChild(el("p", { class: "hidden-note" }, [
          document.createTextNode(h + (h === 1 ? " producto quitado" : " productos quitados") + " de esta sección. "),
          el("button", {
            class: "link", type: "button", text: "Volver a mostrarlos",
            onclick: function () {
              var st = data.st[sec.id] || {};
              Object.keys(st).forEach(function (id) { if (st[id] && st[id].x) write(["st", sec.id, id], null); });
              render();
            }
          })
        ]));
      }
    }
    root.appendChild(card);
    return count;
  }

  function buyList() {
    function wanted(it) { return needsBuy(it) && (!prov || (prov === "-" ? !it.p : it.p === prov)); }
    if (buyBy !== "prov") {
      return SECS.filter(function (s) { return !isProd(s); }).map(function (sec) { return { name: sec.name, items: allItems(sec).filter(wanted) }; })
        .filter(function (g) { return g.items.length; });
    }
    var by = {};
    SECS.forEach(function (sec) { if (!isProd(sec)) allItems(sec).filter(wanted).forEach(function (it) { (by[it.p] || (by[it.p] = [])).push(it); }); });
    return Object.keys(by).sort(function (a, b) { return !a - !b || a.localeCompare(b, "es"); })
      .map(function (p) { return { name: p || "Sin proveedor", items: by[p] }; });
  }
  function buyText(groups) {
    var out = ["Lista de compras · " + new Date().toLocaleDateString("es-CR", { day: "numeric", month: "long", year: "numeric" })];
    groups.forEach(function (g) {
      out.push("", g.name.toUpperCase());
      g.items.forEach(function (it) {
        out.push("• " + it.n + ": " + fmt(Math.max(it.min - it.q, 0)) + " " + it.u + " (hay " + fmt(it.q) + ")");
      });
    });
    return out.join("\n");
  }
  // Lo de producción que está bajo el mínimo: no se compra, se prepara
  function renderToMake(root) {
    SECS.filter(isProd).forEach(function (sec) {
      var its = allItems(sec).filter(needsBuy);
      if (!its.length) return;
      var card = el("div", { class: "sec" });
      card.appendChild(el("h3", { class: "sub", text: "👨‍🍳 Por preparar en cocina (" + its.length + ")" }));
      var ul = el("ul", { class: "items" });
      its.forEach(function (it) {
        ul.appendChild(el("li", { class: "buy s-" + status(it) }, [
          el("div", {}, [el("b", { text: it.n }), el("br"), el("small", { text: "Hay " + fmt(it.q) + " · mínimo " + fmt(it.min) + " " + it.u })]),
          el("span", { class: "need", text: "Hacer " + fmt(Math.max(it.min - it.q, 0)) + " " + it.u })
        ]));
      });
      card.appendChild(ul);
      root.appendChild(card);
    });
  }
  function renderBuy(root, t) {
    renderBuyList(root, t);
    if (!prov) renderToMake(root);
  }
  function renderBuyList(root, t) {
    var groups = buyList();
    if (t.sin) {
      root.appendChild(el("p", { class: "note-box", text: "Faltan " + t.sin + " productos por contar. Mientras un producto no tenga cantidad, no aparece en esta lista: entre a cada sección y póngale cuánto hay (0 si no hay nada)." }));
    }
    var sw = el("div", { class: "chips buy-by" });
    [["prov", "Por proveedor"], ["sec", "Por sección"]].forEach(function (b) {
      sw.appendChild(el("button", { class: "chip", type: "button", "aria-pressed": String(buyBy === b[0]), text: b[1], onclick: function () { buyBy = b[0]; render(); } }));
    });
    root.appendChild(sw);
    if (!groups.length) {
      root.appendChild(el("div", { class: "sec" }, [el("p", { class: "empty", text: t.sin === t.all ? "Todavía no hay nada contado." : prov ? "No hay nada por comprar con este proveedor." : "No hay nada por comprar: todo lo contado está sobre el mínimo. 🎉" })]));
      return;
    }
    var text = buyText(groups);
    var actions = el("div", { class: "buy-actions" });
    if (navigator.share) actions.appendChild(el("button", { class: "btn main", type: "button", text: "Enviar lista", onclick: function (e) { shareText(text, e.currentTarget, "", false); } }));
    actions.appendChild(el("button", { class: "btn" + (navigator.share ? "" : " main"), type: "button", text: "Copiar lista", onclick: function (e) { copyText(text, e.currentTarget, "Lista copiada ✓"); } }));
    actions.appendChild(el("button", { class: "btn", type: "button", text: "Imprimir", onclick: function () { window.print(); } }));
    root.appendChild(actions);
    groups.forEach(function (g) {
      var card = el("div", { class: "sec" });
      card.appendChild(el("h3", { class: "sub", text: g.name + " (" + g.items.length + ")" }));
      var ul = el("ul", { class: "items" });
      g.items.forEach(function (it) {
        ul.appendChild(el("li", { class: "buy s-" + status(it) }, [
          el("div", {}, [el("b", { text: it.n }), el("br"), el("small", { text: "Hay " + fmt(it.q) + " · mínimo " + fmt(it.min) + " " + it.u + " · " + (buyBy === "prov" ? it.sec.name : it.p || "sin proveedor") })]),
          el("span", { class: "need", text: "Comprar " + fmt(Math.max(it.min - it.q, 0)) + " " + it.u })
        ]));
      });
      card.appendChild(ul);
      root.appendChild(card);
    });
  }

  function render() {
    provCache = {};
    if (ui.tab !== BUY && !SECS.some(function (s) { return s.id === ui.tab; })) ui.tab = SECS[0].id;
    var t = totals();
    renderTabs(t);
    renderSummary(t);
    var root = $("view");
    root.textContent = "";
    if (query) {   // la búsqueda revisa todas las secciones
      var found = 0;
      SECS.forEach(function (sec) { found += renderSection(root, sec, false); });
      if (!found) root.appendChild(el("div", { class: "sec" }, [el("p", { class: "empty", text: "No hay ningún producto que coincida con «" + query + "»." })]));
      return;
    }
    if (ui.tab === BUY) return renderBuy(root, t);
    SECS.forEach(function (sec) { if (sec.id === ui.tab) renderSection(root, sec, true); });
  }

  /* ---------- acciones ---------- */
  $("search").addEventListener("input", function (e) { query = e.target.value.trim(); editing = ""; render(); });
  $("provSel").addEventListener("change", function (e) { prov = e.target.value; pendingRender = false; e.target.blur(); render(); });
  $("printBtn").addEventListener("click", function () { window.print(); });
  $("exportBtn").addEventListener("click", function () {
    var blob = new Blob([JSON.stringify({ inventario: data }, null, 2)], { type: "application/json" });
    var a = el("a", { href: URL.createObjectURL(blob), download: "inventario-restaurante.json" });
    document.body.appendChild(a); a.click(); a.remove();
  });
  $("importBtn").addEventListener("click", function () { $("importFile").click(); });
  $("importFile").addEventListener("change", function (e) {
    var f = e.target.files[0];
    if (!f) return;
    var r = new FileReader();
    r.onload = function () {
      try {
        var s = JSON.parse(r.result);
        if (!s || !s.inventario || typeof s.inventario !== "object") throw new Error();
        if (!confirm("¿Reemplazar todo el inventario" + (DB && team ? " (para todo el equipo)" : "") + " con el archivo importado?")) return;
        setAt([], s.inventario);
        write([], data);
        render();
      } catch (err) { alert("Ese archivo no es una copia válida de este inventario."); }
    };
    r.readAsText(f);
    e.target.value = "";
  });
  window.addEventListener("hashchange", function () {
    var t = readHashTeam();
    if (t && t !== team) { team = t; queue = []; saveLocal(); location.reload(); }
  });
  window.addEventListener("online", connect);

  /* ---------- inicio ---------- */
  loadLocal();
  var fromLink = readHashTeam();
  if (fromLink && fromLink !== team) { team = fromLink; queue = []; saveLocal(); }
  if (DB && team && !fromLink) history.replaceState(null, "", "#equipo=" + team);
  renderSync();
  render();
  connect();
})();
