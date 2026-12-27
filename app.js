// Encuesta del tablet: dibuja las pantallas y conecta la lógica pura (logica.js) con el
// navegador: fetch, localStorage, temporizadores y DOM. Las reglas viven en logica.js y se
// prueban en Node; aquí queda solo lo que necesita un navegador.

(function () {
  'use strict';

  var TIEMPO_ESPERA_RED_MS = 20000; // Apps Script puede tardar varios segundos en despertar
  var REVISAR_VERSION_MS = 5 * 60 * 1000;
  var DURACION_AVISO_MS = 2500;

  var almacen = window.localStorage;
  var raiz = document.getElementById('app');

  // Código con que se cargó esta página: lo pone scripts/sellar-encuesta.js al publicar.
  // En npm run dev no hay sello y la página nunca se recarga sola.
  var CODIGO_PROPIO = (function () {
    var m = document.querySelector('meta[name="version-codigo"]');
    return m ? m.getAttribute('content') || '' : '';
  })();

  var payload = null; // definición en uso
  var pendiente = null; // versión nueva que espera volver a la pantalla de staff
  var sesion = null;
  var vista = 'cargando'; // cargando | configuracion | error | encuesta | gracias
  var enviando = false;
  var temporizadorInactividad = null;
  var temporizadorGracias = null;
  var vaciandoCola = false;

  // ── Backend ─────────────────────────────────────────────────────────────────────────────

  function urlBackend() {
    return almacen.getItem(CLAVES.urlBackend) || window.URL_BACKEND_POR_DEFECTO || '';
  }

  function conTiempoLimite(url, opciones) {
    var control = new AbortController();
    var t = setTimeout(function () { control.abort(); }, TIEMPO_ESPERA_RED_MS);
    opciones.signal = control.signal;
    return fetch(url, opciones).then(function (r) {
      clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json(); // si Apps Script responde una página de error en HTML, esto lanza
    }, function (err) {
      clearTimeout(t);
      throw err;
    });
  }

  function pedirDefinicion() {
    var url = urlBackend();
    var separador = url.indexOf('?') === -1 ? '?' : '&';
    return conTiempoLimite(url + separador + 'recurso=config', { cache: 'no-store' }).then(function (p) {
      if (!p || !Array.isArray(p.preguntas) || !Array.isArray(p.grupos)) throw new Error('definición inválida');
      almacen.setItem(CLAVES.payload, JSON.stringify(p));
      return p;
    });
  }

  /** POST como text/plain: con application/json el navegador haría un preflight que Apps Script no responde. */
  function post(texto) {
    return conTiempoLimite(urlBackend(), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: texto,
      cache: 'no-store',
    });
  }

  function deps() {
    return { post: post, almacen: almacen, secreto: almacen.getItem(CLAVES.secreto) || '' };
  }

  function nuevoId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    // Chrome del tablet tiene randomUUID; esto es solo por si se abre en un navegador viejo.
    var b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  function vaciarColaEnSegundoPlano() {
    if (vaciandoCola || !leerCola(almacen).length) return;
    vaciandoCola = true;
    vaciarCola(deps()).catch(function () {}).then(function () {
      vaciandoCola = false;
      if (vista === 'encuesta' && sesion && sesion.paso === 'staff') dibujar();
    });
  }

  function mandarEnSegundoPlano(envio) {
    if (!envio) return Promise.resolve();
    return mandarEnvio(envio, deps()).catch(function () {
      encolar(almacen, envio); // un error inesperado no debe perder el envío
    });
  }

  // ── Ciclo de la encuesta ────────────────────────────────────────────────────────────────

  function arrancar() {
    atraparBotonAtras();
    var params = new URLSearchParams(location.search);
    if (params.has('configurar') || !almacen.getItem(CLAVES.secreto) || !urlBackend()) {
      vista = 'configuracion';
      return dibujar();
    }
    cargar();
  }

  function cargar() {
    vista = 'cargando';
    dibujar();
    pedirDefinicion().catch(function () {
      // Capa 3 de respaldo: la última definición que llegó a este tablet.
      try { return JSON.parse(almacen.getItem(CLAVES.payload) || 'null'); } catch (e) { return null; }
    }).then(function (p) {
      if (!p) {
        vista = 'error';
        return dibujar();
      }
      payload = p;
      nuevaSesion();
      vaciarColaEnSegundoPlano();
      setInterval(revisarVersion, REVISAR_VERSION_MS);
    });
  }

  /** Vuelve a la pantalla de staff con todo en blanco. Aquí, y solo aquí, entra una versión nueva. */
  function nuevaSesion() {
    detenerInactividad();
    clearTimeout(temporizadorGracias);
    if (pendiente) {
      payload = pendiente;
      pendiente = null;
    }
    sesion = crearSesion(payload);
    enviando = false;
    vista = 'encuesta';
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    dibujar();
    revisarVersion();
    vaciarColaEnSegundoPlano();
  }

  function revisarVersion() {
    revisarCodigo();
    pedirDefinicion().then(function (p) {
      if (p.version_encuesta === payload.version_encuesta) return;
      if (vista === 'encuesta' && puedeCambiarVersion(sesion)) {
        payload = p;
        pendiente = null;
        sesion = crearSesion(payload);
        dibujar();
      } else {
        pendiente = p;
      }
    }).catch(function () { /* se sigue con la que hay */ });
  }

  /**
   * Si hay código nuevo publicado, recarga la página para tomarlo (la definición nueva no lo
   * necesita: entra sola). Solo en la pantalla de staff sin tocar y sin un envío en curso; la cola
   * vive en localStorage, así que sobrevive a la recarga. La URL nueva lleva ?v= para que el
   * navegador no reuse la página vieja de su caché.
   */
  function revisarCodigo() {
    if (!CODIGO_PROPIO) return;
    conTiempoLimite('version.json', { cache: 'no-store' }).then(function (j) {
      if (vista !== 'encuesta' || enviando || vaciandoCola) return;
      var decision = debeRecargarCodigo({
        propia: CODIGO_PROPIO,
        publicada: j && j.codigo,
        ultimaRecarga: Number(almacen.getItem(CLAVES.ultimaRecarga)) || null,
        ahora: Date.now(),
        sesion: sesion,
      });
      if (!decision) return;
      almacen.setItem(CLAVES.ultimaRecarga, String(Date.now()));
      location.replace(location.pathname + '?v=' + encodeURIComponent(j.codigo));
    }).catch(function () { /* sin red o sin version.json: se sigue con el código que hay */ });
  }

  function alSiguienteStaff() {
    if (!irAVentas(sesion)) return;
    dibujar();
  }

  function alEntregar() {
    if (!entregar(sesion, nuevoId())) return;
    iniciarInactividad();
    dibujar();
  }

  function alRechazar() {
    var envio = rechazar(sesion, nuevoId());
    if (!envio) return;
    mandarEnSegundoPlano(envio);
    nuevaSesion();
    avisar('Registrado. Gracias.');
  }

  function alEnviar(boton) {
    if (enviando) return;
    var envio = confirmarEnvio(sesion);
    if (!envio) return;
    enviando = true;
    detenerInactividad();
    boton.disabled = true;
    boton.classList.add('girando');
    boton.setAttribute('aria-busy', 'true');
    // Pase lo que pase, la clienta ve las gracias: si no llegó, quedó en la cola.
    mandarEnSegundoPlano(envio).then(mostrarGracias);
  }

  function mostrarGracias() {
    vista = 'gracias';
    dibujar();
    var segundos = Number(payload.config && payload.config.duracion_pantalla_gracias_segundos) || 6;
    temporizadorGracias = setTimeout(nuevaSesion, segundos * 1000);
  }

  // ── Inactividad ─────────────────────────────────────────────────────────────────────────

  function segundosInactividad() {
    return Number(payload.config && payload.config.timeout_inactividad_segundos) || 60;
  }

  function iniciarInactividad() {
    detenerInactividad();
    temporizadorInactividad = setTimeout(alVencerInactividad, segundosInactividad() * 1000);
  }

  function detenerInactividad() {
    clearTimeout(temporizadorInactividad);
    temporizadorInactividad = null;
  }

  function alVencerInactividad() {
    if (vista !== 'encuesta' || !sesion || sesion.paso !== 'clienta') return;
    // Lo que escribió la clienta se descarta; los servicios realizados sí viajan, para la tasa de respuesta.
    mandarEnSegundoPlano(abandonar(sesion));
    nuevaSesion();
  }

  ['pointerdown', 'keydown', 'input', 'scroll'].forEach(function (evento) {
    document.addEventListener(evento, function () {
      if (temporizadorInactividad) iniciarInactividad();
    }, { passive: true, capture: true });
  });

  /** Atrás del navegador o del sistema: no vuelve a la pantalla de staff ni a la clienta anterior. */
  function atraparBotonAtras() {
    history.pushState({ trampa: true }, '', location.href);
    window.addEventListener('popstate', function () {
      history.pushState({ trampa: true }, '', location.href);
    });
  }

  // ── Dibujo ──────────────────────────────────────────────────────────────────────────────

  function el(etiqueta, atributos, hijos) {
    var n = document.createElement(etiqueta);
    Object.keys(atributos || {}).forEach(function (k) {
      var v = atributos[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'clase') n.className = v;
      else if (k === 'texto') n.textContent = v;
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    });
    (hijos || []).forEach(function (h) {
      if (h) n.appendChild(typeof h === 'string' ? document.createTextNode(h) : h);
    });
    return n;
  }

  function dibujar() {
    var contenido;
    if (vista === 'cargando') contenido = el('p', { clase: 'cargando', texto: 'Cargando…' });
    else if (vista === 'configuracion') contenido = pantallaConfiguracion();
    else if (vista === 'error') contenido = pantallaError();
    else if (vista === 'gracias') contenido = pantallaGracias();
    else if (sesion.paso === 'staff') contenido = pantallaStaff();
    else if (sesion.paso === 'ventas') contenido = sesion.filtro ? pantallaFiltro() : pantallaVentas();
    else contenido = pantallaClienta();
    // Se reemplaza todo el contenido: ningún campo de la clienta anterior sobrevive en el DOM.
    raiz.replaceChildren(contenido);
    raiz.scrollTop = 0;
    window.scrollTo(0, 0);
  }

  /** Redibuja la pantalla actual sin perder el foco ni el scroll (al marcar una opción). */
  function actualizar() {
    var y = window.scrollY;
    dibujar();
    window.scrollTo(0, y);
  }

  function pantallaStaff() {
    var avisos = [];
    if (secretoRechazado(almacen)) {
      avisos.push(el('div', { clase: 'aviso aviso-error', role: 'alert' }, [
        'El servidor no acepta el secreto de este tablet. Las respuestas quedan guardadas aquí hasta corregirlo. ',
        el('a', { href: '?configurar=1', texto: 'Configurar' }),
      ]));
    }
    var nCola = leerCola(almacen).length;
    if (nCola) {
      avisos.push(el('div', { clase: 'aviso', texto: nCola === 1
        ? '1 envío pendiente de mandar. Se reintenta solo.'
        : nCola + ' envíos pendientes de mandar. Se reintentan solos.' }));
    }

    var listo = staffCompleto(sesion);
    return el('section', { clase: 'pantalla pantalla-staff' }, [
      el('header', { clase: 'cabecera' }, [el('p', { clase: 'marca', texto: 'Nikonova Salon' })]),
    ].concat(avisos, gruposDe(sesion.pantallas.staff), [
      el('div', { clase: 'acciones acciones-staff' }, [
        el('button', { clase: 'boton boton-principal', type: 'button', disabled: !listo, onclick: alSiguienteStaff,
          texto: 'Siguiente' }),
      ]),
      el('p', { clase: 'pie', texto: 'Versión ' + payload.version_encuesta
        + (CODIGO_PROPIO ? ' · código ' + CODIGO_PROPIO.slice(0, 6) : '') }),
    ]));
  }

  // Pantalla de ventas (E6b): la completa el equipo antes de entregar el tablet.
  var TEXTOS_VENTA = {
    upsale: { pregunta: '¿Hubo upsale?', ayuda: 'Lo que le ofrecieron y la clienta agregó' },
    pedida: { pregunta: '¿La clienta compró productos?', ayuda: 'Productos que pidió por su cuenta' },
  };

  function pantallaVentas() {
    var listo = ventasCompletas(sesion);
    var items = itemsVentas(sesion);
    var bloques = tiposVentaVisibles(sesion).map(function (tipo) { return bloqueVenta(tipo, items[tipo]); });
    if (!bloques.length) bloques = [el('p', { clase: 'aviso', texto: 'No hay servicios ni productos cargados para registrar ventas.' })];
    return el('section', { clase: 'pantalla pantalla-ventas' }, [
      el('header', { clase: 'cabecera' }, [
        el('p', { clase: 'marca', texto: 'Nikonova Salon' }),
        el('p', { clase: 'indicador', texto: 'Ventas' }),
      ]),
    ].concat(bloques, [
      el('div', { clase: 'acciones acciones-ventas' }, [
        el('button', { clase: 'boton boton-secundario', type: 'button', texto: 'Atrás',
          onclick: function () { volverAStaff(sesion); dibujar(); } }),
        el('span', { clase: 'separador' }),
        el('button', { clase: 'boton boton-secundario', type: 'button', disabled: !listo, onclick: alRechazar,
          texto: 'No quiso responder' }),
        el('button', { clase: 'boton boton-principal', type: 'button', disabled: !listo, onclick: alEntregar,
          texto: 'Entregar a la clienta' }),
      ]),
    ]));
  }

  function bloqueVenta(tipo, lista) {
    var idEnunciado = 'venta-' + tipo;
    var hubo = sesion.ventas[tipo];
    function siNo(valor, texto) {
      return el('button', {
        clase: 'opcion opcion-si-no' + (hubo === valor ? ' elegida' : ''), type: 'button', role: 'radio',
        'aria-checked': hubo === valor ? 'true' : 'false', texto: texto,
        onclick: function () { marcarHubo(sesion, tipo, valor); actualizar(); },
      });
    }
    var hijos = [
      el('div', { clase: 'venta-cabeza' }, [
        el('div', {}, [
          el('p', { clase: 'enunciado', id: idEnunciado, texto: TEXTOS_VENTA[tipo].pregunta }),
          el('p', { clase: 'venta-ayuda', texto: TEXTOS_VENTA[tipo].ayuda }),
        ]),
        el('div', { clase: 'si-no', role: 'radiogroup', 'aria-labelledby': idEnunciado }, [siNo(true, 'Sí'), siNo(false, 'No')]),
      ]),
    ];
    if (hubo === true) {
      var servicios = lista.filter(function (x) { return x.categoria === 'servicio'; });
      if (servicios.length) {
        hijos.push(el('div', { clase: 'items-venta', role: 'group', 'aria-labelledby': idEnunciado }, servicios.map(function (x) {
          var marcado = itemMarcado(sesion, tipo, x.categoria, x.id);
          return el('button', {
            clase: 'opcion item-venta' + (marcado ? ' elegida' : ''), type: 'button',
            'aria-pressed': marcado ? 'true' : 'false', texto: x.etiqueta,
            onclick: function () { alternarItem(sesion, tipo, x.categoria, x.id); actualizar(); },
          });
        })));
      }
      if (lista.length > servicios.length) {
        hijos.push(el('div', { clase: 'elegidos' }, [
          el('button', { clase: 'boton-agregar', type: 'button', texto: 'Agregar productos',
            onclick: function () { abrirFiltro(sesion, tipo); dibujar(); } }),
        ]));
      }
      var marcados = lista.filter(function (x) { return itemMarcado(sesion, tipo, x.categoria, x.id); });
      if (marcados.length) {
        hijos.push(el('div', { clase: 'filas-personas' }, [
          el('p', { clase: 'items-subtitulo', texto: '¿Quién lo vendió?' }),
        ].concat(marcados.map(function (x) { return filaVendedora(tipo, x); }))));
      } else {
        hijos.push(el('p', { clase: 'venta-ayuda', texto: 'Marca al menos uno.' }));
      }
      var sinRealizar = tipo === 'upsale' ? upsalesSinRealizar(sesion) : [];
      if (sinRealizar.length) {
        hijos.push(el('p', { clase: 'aviso', role: 'status', texto: sinRealizar.join(', ') +
          (sinRealizar.length === 1 ? ' no está' : ' no están') + ' en los servicios realizados. Si se hizo hoy, vuelve atrás y agrégalo.' }));
      }
    }
    return el('div', { clase: 'bloque-venta' }, hijos);
  }

  /** Un ítem vendido y el equipo para elegir quién lo vendió. Los productos se quitan aquí; los servicios, en su grilla. */
  function filaVendedora(tipo, x) {
    var actual = vendedoraDe(sesion, tipo, x.categoria, x.id);
    var idFila = ['vendedora', tipo, x.categoria, x.id].join('-');
    return el('div', { clase: 'fila-personas' }, [
      x.categoria === 'producto'
        ? el('button', { clase: 'elegido', type: 'button', id: idFila, texto: x.etiqueta + ' ✕', 'aria-label': 'Quitar ' + x.etiqueta,
          onclick: function () { alternarItem(sesion, tipo, x.categoria, x.id); actualizar(); } })
        : el('p', { clase: 'fila-nombre', id: idFila, texto: x.etiqueta }),
      el('div', { clase: 'personas', role: 'radiogroup', 'aria-label': 'Quién vendió ' + x.etiqueta }, equipoParaVender(sesion).map(function (p) {
        return el('button', {
          clase: 'opcion persona' + (p.id === actual ? ' elegida' : ''), type: 'button', role: 'radio',
          'aria-checked': p.id === actual ? 'true' : 'false', texto: p.etiqueta,
          onclick: function () { elegirVendedora(sesion, tipo, x.categoria, x.id, p.id); actualizar(); },
        });
      })),
    ]);
  }

  /** Un producto elegido: se quita con un toque. */
  function botonElegido(venta, x, despues) {
    return el('button', { clase: 'elegido', type: 'button', texto: x.etiqueta + ' ✕', 'aria-label': 'Quitar ' + x.etiqueta,
      onclick: function () { alternarItem(sesion, venta, 'producto', x.id); despues(); } });
  }

  /**
   * Filtro de productos, a pantalla completa. El buscador se dibuja una sola vez y lo demás se
   * redibuja en `refrescar`: así escribir no pierde el foco, el cursor ni el teclado.
   */
  function pantallaFiltro() {
    var venta = sesion.filtro.venta;
    var elegidos = el('div', { clase: 'elegidos filtro-elegidos' });
    var resultados = el('div', { clase: 'filtro-resultados' });
    var buscador = el('input', {
      clase: 'campo', type: 'text', placeholder: 'Buscar producto…', 'aria-label': 'Buscar producto',
      autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search',
      oninput: function () { buscarEnFiltro(sesion, buscador.value); refrescar(); },
      onkeydown: function (ev) { if (ev.key === 'Enter') buscador.blur(); }, // guarda el teclado
    });

    function filaBotones(campo, titulo, botones) {
      if (!botones.length) return ''; // ningún producto coincide con la búsqueda
      return el('div', { clase: 'filtro-botones', role: 'group', 'aria-label': titulo }, [
        el('p', { clase: 'items-subtitulo', texto: titulo }),
      ].concat(botones.map(function (b) {
        return el('button', {
          clase: 'filtro-boton' + (b.activo ? ' elegida' : ''), type: 'button', 'aria-pressed': b.activo ? 'true' : 'false',
          onclick: function () { alternarFiltro(sesion, campo, b.clave); refrescar(); },
        }, [b.etiqueta + ' ', el('small', { texto: String(b.cuantos) })]);
      })));
    }

    function refrescar() {
      var v = vistaFiltro(sesion);
      var marcados = productosElegidos(sesion, venta);
      var n = v.productos.length;
      var altoAntes = elegidos.offsetHeight;
      elegidos.replaceChildren.apply(elegidos, marcados.length
        ? marcados.map(function (x) { return botonElegido(venta, x, refrescar); })
        : [el('p', { clase: 'venta-ayuda', texto: 'Aquí se juntan los productos que elijas.' })]);
      resultados.replaceChildren(
        filaBotones('marca', 'Marca', v.marcas),
        filaBotones('tipo', 'Tipo', v.tipos),
        el('div', { clase: 'filtro-cuenta' }, [
          el('p', { clase: 'venta-ayuda', texto: n === 0 ? 'Ningún producto coincide.' : n + (n === 1 ? ' producto' : ' productos') }),
          v.hayFiltros ? el('button', { clase: 'filtro-quitar', type: 'button', texto: 'Quitar filtros',
            onclick: function () { quitarFiltros(sesion); buscador.value = ''; refrescar(); } }) : null,
        ]),
        el('div', { clase: 'filtro-lista' }, v.productos.map(function (x) {
          var marcado = itemMarcado(sesion, venta, 'producto', x.id);
          return el('button', {
            clase: 'opcion filtro-producto' + (marcado ? ' elegida' : ''), type: 'button', 'aria-pressed': marcado ? 'true' : 'false',
            onclick: function () { alternarItem(sesion, venta, 'producto', x.id); refrescar(); },
          }, [x.etiqueta, el('small', { texto: x.marca })]);
        }))
      );
      // Si los elegidos ocupan otra línea, la lista no se corre bajo el dedo.
      if (altoAntes) window.scrollBy(0, elegidos.offsetHeight - altoAntes);
    }

    refrescar();
    return el('section', { clase: 'pantalla pantalla-filtro' }, [
      el('div', { clase: 'filtro-cabeza' }, [
        el('div', { clase: 'filtro-titulo' }, [
          el('p', { clase: 'enunciado', texto: venta === 'upsale' ? 'Productos del upsale' : 'Productos que compró' }),
          el('button', { clase: 'boton boton-principal', type: 'button', texto: 'Listo',
            onclick: function () { cerrarFiltro(sesion); dibujar(); } }),
        ]),
        elegidos,
        buscador,
      ]),
      resultados,
    ]);
  }

  function pantallaClienta() {
    var ultima = esUltima(sesion);
    var botonAvanzar = el('button', {
      clase: 'boton boton-principal', type: 'button',
      texto: ultima ? 'Enviar' : 'Siguiente',
      onclick: function (ev) {
        if (ultima) return alEnviar(ev.currentTarget);
        siguiente(sesion);
        dibujar();
      },
    });
    var botonAtras = sesion.indice > 0 ? el('button', {
      clase: 'boton boton-secundario', type: 'button', texto: 'Atrás',
      onclick: function () { atras(sesion); dibujar(); },
    }) : el('span');

    return el('section', { clase: 'pantalla pantalla-clienta' }, [
      el('header', { clase: 'cabecera' }, [
        el('p', { clase: 'marca', texto: 'Nikonova Salon' }),
        el('p', { clase: 'indicador', texto: indicador(sesion) }),
      ]),
    ].concat(gruposDe(pantallaActual(sesion)), [
      el('div', { clase: 'acciones acciones-clienta' }, [botonAtras, botonAvanzar]),
    ]));
  }

  function gruposDe(pantalla) {
    return pantalla.grupos.map(function (g) {
      return el('div', { clase: 'grupo' }, [
        g.mostrarTitulo ? el('h2', { clase: 'grupo-titulo', texto: g.etiqueta }) : null,
      ].concat(g.preguntas.map(preguntaDe)));
    });
  }

  function preguntaDe(q) {
    var staff = idsRealizados(sesion);
    if (q.id === staff.servicio) return preguntaServicios(q);
    if (q.id === staff.profesional) return null; // se dibuja dentro de la de servicios
    var idEnunciado = 'enunciado-' + q.id;
    var control;
    if (q.tipo === 'estrellas_5') control = controlEstrellas(q, idEnunciado);
    else if (q.tipo === 'escala_0_10') control = controlEscala(q, idEnunciado);
    else if (q.tipo === 'opcion_unica') control = controlOpciones(q, idEnunciado);
    else control = controlTexto(q, idEnunciado);
    return el('div', { clase: 'pregunta pregunta-' + q.tipo }, [
      el('p', { clase: 'enunciado', id: idEnunciado, texto: q.texto }),
      control,
    ]);
  }

  /**
   * Servicios realizados (ADR 0007): cada servicio marcado abre su fila para elegir quién lo hizo.
   * El texto de la fila sale de la pregunta del equipo: «Corte: ¿quién lo hizo?».
   */
  function preguntaServicios(q) {
    var idEnunciado = 'enunciado-' + q.id;
    var deQuien = sesion.preguntas[idsRealizados(sesion).profesional];
    var textoQuien = deQuien ? deQuien.texto.replace(/^(¿?)(.)/, function (_, signo, letra) { return signo + letra.toLowerCase(); }) : '';
    var filas = realizadosDe(sesion).map(function (r) {
      var titulo = r.etiqueta + ': ' + textoQuien;
      return el('div', { clase: 'fila-servicio' }, [
        el('p', { clase: 'fila-nombre', texto: titulo }),
        el('div', { clase: 'personas', role: 'group', 'aria-label': titulo }, equipoDe(sesion).map(function (p) {
          var marcada = r.profesionales.indexOf(p.id) !== -1;
          return el('button', {
            clase: 'opcion persona' + (marcada ? ' elegida' : ''), type: 'button',
            'aria-pressed': marcada ? 'true' : 'false', texto: p.etiqueta,
            onclick: function () { alternarProfesional(sesion, r.servicio, p.id); actualizar(); },
          });
        })),
      ]);
    });
    return el('div', { clase: 'pregunta pregunta-servicios' }, [
      el('p', { clase: 'enunciado', id: idEnunciado, texto: q.texto }),
      el('div', { clase: 'opciones', role: 'group', 'aria-labelledby': idEnunciado }, (q.opciones || []).map(function (o) {
        var marcado = !!sesion.realizados[o.id];
        return el('button', {
          clase: 'opcion' + (marcado ? ' elegida' : ''), type: 'button',
          'aria-pressed': marcado ? 'true' : 'false', texto: o.etiqueta,
          onclick: function () { alternarServicio(sesion, o.id); actualizar(); },
        });
      })),
    ].concat(filas));
  }

  function elegir(q, valor) {
    responder(sesion, q.id, valor);
    actualizar();
  }

  function controlEstrellas(q, idEnunciado) {
    var actual = sesion.valores[q.id] || 0;
    var botones = [];
    for (var i = 1; i <= 5; i++) {
      (function (n) {
        botones.push(el('button', {
          clase: 'estrella' + (n <= actual ? ' llena' : ''), type: 'button', role: 'radio',
          'aria-checked': n === actual ? 'true' : 'false', 'aria-label': n + (n === 1 ? ' estrella' : ' estrellas'),
          onclick: function () { elegir(q, n); },
        }, [el('span', { 'aria-hidden': 'true', texto: '★' })]));
      })(i);
    }
    return el('div', { clase: 'estrellas', role: 'radiogroup', 'aria-labelledby': idEnunciado }, botones);
  }

  function controlEscala(q, idEnunciado) {
    var actual = sesion.valores[q.id];
    var botones = [];
    for (var i = 0; i <= 10; i++) {
      (function (n) {
        botones.push(el('button', {
          clase: 'numero' + (n === actual ? ' elegido' : ''), type: 'button', role: 'radio',
          'aria-checked': n === actual ? 'true' : 'false', texto: String(n),
          onclick: function () { elegir(q, n); },
        }));
      })(i);
    }
    var cfg = q.config || {};
    return el('div', { clase: 'escala' }, [
      el('div', { clase: 'numeros', role: 'radiogroup', 'aria-labelledby': idEnunciado }, botones),
      el('div', { clase: 'extremos', 'aria-hidden': 'true' }, [
        el('span', { texto: cfg.etiqueta_min || '' }),
        el('span', { texto: cfg.etiqueta_max || '' }),
      ]),
    ]);
  }

  function controlOpciones(q, idEnunciado) {
    var actual = sesion.valores[q.id];
    return el('div', { clase: 'opciones', role: 'radiogroup', 'aria-labelledby': idEnunciado },
      (q.opciones || []).map(function (o) {
        return el('button', {
          clase: 'opcion' + (o.id === actual ? ' elegida' : ''), type: 'button', role: 'radio',
          'aria-checked': o.id === actual ? 'true' : 'false', texto: o.etiqueta,
          onclick: function () { elegir(q, o.id); },
        });
      }));
  }

  function controlTexto(q, idEnunciado) {
    var largo = q.tipo === 'texto_largo';
    // Sin <form>, sin name y con autocomplete="off": Chrome no debe ofrecer lo que escribió la clienta anterior.
    var campo = el(largo ? 'textarea' : 'input', {
      clase: 'campo', 'aria-labelledby': idEnunciado,
      maxlength: String(maxLargo(q, payload.config)),
      autocomplete: 'off', autocorrect: largo ? null : 'off', spellcheck: largo ? 'true' : 'false',
      autocapitalize: largo ? 'sentences' : 'words',
      rows: largo ? '3' : null, type: largo ? null : 'text',
      enterkeyhint: 'done',
    });
    campo.value = sesion.valores[q.id] || '';
    campo.addEventListener('input', function () { responder(sesion, q.id, campo.value); });
    if (!largo) {
      campo.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') campo.blur(); });
    }
    return campo;
  }

  function pantallaGracias() {
    return el('section', { clase: 'pantalla pantalla-gracias', onclick: nuevaSesion }, [
      el('p', { clase: 'gracias-titulo', texto: '¡Gracias!' }),
      el('p', { clase: 'gracias-texto', texto: 'Tu opinión nos ayuda a mejorar.' }),
    ]);
  }

  function pantallaError() {
    return el('section', { clase: 'pantalla pantalla-mensaje' }, [
      el('p', { clase: 'mensaje-titulo', texto: 'No se pudo cargar la encuesta' }),
      el('p', { texto: 'Revisa que el tablet tenga internet y vuelve a intentarlo.' }),
      el('button', { clase: 'boton boton-principal', type: 'button', texto: 'Reintentar', onclick: cargar }),
      el('p', { clase: 'pie' }, [el('a', { href: '?configurar=1', texto: 'Configurar este tablet' })]),
    ]);
  }

  function pantallaConfiguracion() {
    var secreto = el('input', { clase: 'campo', id: 'cfg-secreto', type: 'text', autocomplete: 'off',
      autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
    secreto.value = almacen.getItem(CLAVES.secreto) || '';
    var url = el('input', { clase: 'campo', id: 'cfg-url', type: 'url', autocomplete: 'off',
      autocapitalize: 'off', spellcheck: 'false', placeholder: 'https://script.google.com/macros/s/…/exec' });
    url.value = urlBackend();
    var error = el('p', { clase: 'aviso aviso-error', role: 'alert', hidden: true });

    function guardar() {
      var s = secreto.value.trim();
      var u = url.value.trim();
      if (!s || !/^https?:\/\//.test(u)) {
        error.textContent = !s ? 'Falta el secreto.' : 'La dirección tiene que empezar con https://';
        error.hidden = false;
        return;
      }
      almacen.setItem(CLAVES.secreto, s);
      // Solo se guarda la dirección si es distinta de la publicada en config.js: así, si el
      // proyecto se vuelve a publicar con otra URL, basta actualizar config.js.
      if (u === window.URL_BACKEND_POR_DEFECTO) almacen.removeItem(CLAVES.urlBackend);
      else almacen.setItem(CLAVES.urlBackend, u);
      almacen.removeItem(CLAVES.secretoRechazado); // se sabrá en el próximo envío
      location.replace(location.pathname);
    }

    return el('section', { clase: 'pantalla pantalla-configuracion' }, [
      el('h1', { clase: 'mensaje-titulo', texto: 'Configurar este tablet' }),
      el('p', { texto: 'El secreto de captura está en la hoja Config del spreadsheet (clave secreto_captura). Se ingresa una sola vez.' }),
      el('label', { for: 'cfg-secreto', clase: 'etiqueta', texto: 'Secreto de captura' }),
      secreto,
      el('label', { for: 'cfg-url', clase: 'etiqueta', texto: 'Dirección del backend (/exec)' }),
      url,
      error,
      el('div', { clase: 'acciones' }, [
        el('button', { clase: 'boton boton-principal', type: 'button', texto: 'Guardar', onclick: guardar }),
      ]),
    ]);
  }

  function avisar(texto) {
    var t = el('div', { clase: 'notificacion', role: 'status', texto: texto });
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, DURACION_AVISO_MS);
  }

  arrancar();
})();
