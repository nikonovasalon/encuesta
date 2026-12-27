// Lógica pura de la encuesta del tablet: pantallas, sesión, armado del envío, reintento y cola.
//
// Sin build y sin módulos: el navegador carga este archivo con <script> y las pruebas lo cargan
// con node:vm (test/encuesta.test.js), igual que src/compartido. Por eso todo va con `var` y
// funciones globales. Nada aquí toca el DOM, fetch ni localStorage directamente: app.js le pasa
// esas piezas (`post`, `almacen`) para que se puedan probar con falsos.

var CLAVES = {
  secreto: 'encuesta.secreto',
  urlBackend: 'encuesta.url_backend',
  payload: 'encuesta.payload', // copia local de la última definición (capa 3 de respaldo)
  cola: 'encuesta.cola',
  secretoRechazado: 'encuesta.secreto_rechazado',
  ultimaRecarga: 'encuesta.ultima_recarga', // cuándo se recargó la página por código nuevo (ms)
};

var LARGO_TEXTO_POR_DEFECTO = 500; // el mismo valor por defecto de max_largo_texto en el backend

// ── Definición ─────────────────────────────────────────────────────────────────────────────

/**
 * Arma las pantallas desde el payload de GET ?recurso=config. El payload ya trae grupos y
 * preguntas activas, ordenados. La pantalla 0 es la de staff; las demás son de la clienta,
 * en orden de número (no tienen que ser consecutivas).
 *
 * Devuelve { staff: Pantalla|null, clienta: [Pantalla] }, con
 * Pantalla = { numero, grupos: [{ id, etiqueta, mostrarTitulo, preguntas }] }.
 */
function armarPantallas(payload) {
  var porGrupo = {};
  payload.preguntas.forEach(function (q) { (porGrupo[q.grupo] = porGrupo[q.grupo] || []).push(q); });

  var porNumero = {};
  payload.grupos.forEach(function (g) {
    var preguntas = porGrupo[g.id] || [];
    if (!preguntas.length) return;
    var p = porNumero[g.pantalla] = porNumero[g.pantalla] || { numero: g.pantalla, grupos: [] };
    // El título va solo en la pantalla de staff y con dos o más preguntas: con una repetiría el
    // enunciado, y en las pantallas de la clienta ocupa espacio sin ayudar (se quitó «Cierre»).
    var mostrarTitulo = g.pantalla === 0 && preguntas.length >= 2;
    p.grupos.push({ id: g.id, etiqueta: g.etiqueta, mostrarTitulo: mostrarTitulo, preguntas: preguntas });
  });

  var numeros = Object.keys(porNumero).map(Number).sort(function (a, b) { return a - b; });
  return {
    staff: porNumero[0] || null,
    clienta: numeros.filter(function (n) { return n !== 0; }).map(function (n) { return porNumero[n]; }),
  };
}

function idsDePantalla(pantalla) {
  var ids = [];
  if (pantalla) pantalla.grupos.forEach(function (g) { g.preguntas.forEach(function (q) { ids.push(q.id); }); });
  return ids;
}

/** Tope de una respuesta abierta: el menor entre el de la pregunta y max_largo_texto. */
function maxLargo(pregunta, config) {
  var global = Number(config && config.max_largo_texto);
  var max = global > 0 ? global : LARGO_TEXTO_POR_DEFECTO;
  var propio = Number(pregunta.config && pregunta.config.max_largo);
  return propio > 0 && propio < max ? propio : max;
}

// ── Sesión: una encuesta en curso en el tablet ─────────────────────────────────────────────
//
// paso: 'staff' → 'ventas' → 'clienta' → 'enviando'. Una sesión nueva por cada clienta: nada
// de la anterior sobrevive (privacidad en el dispositivo).

function crearSesion(payload) {
  var pantallas = armarPantallas(payload);
  var preguntas = {};
  payload.preguntas.forEach(function (q) { preguntas[q.id] = q; });
  return {
    payload: payload,
    pantallas: pantallas,
    preguntas: preguntas,
    idsStaff: idsDePantalla(pantallas.staff),
    paso: 'staff',
    indice: 0, // pantalla de la clienta en curso
    valores: {},
    realizados: {}, // servicio marcado → conjunto de profesionales: { corte: { olga: true } }
    // Pantalla de ventas: null = sin responder, true = Sí, false = No. `marcados` va de la clave
    // 'tipo|categoria|item' a la vendedora elegida ('' si nadie la eligió todavía).
    ventas: { upsale: null, pedida: null },
    marcados: {},
    filtro: null, // filtro de productos abierto: { venta, busqueda, marca, tipo }
    id_envio: null,
  };
}

/** Guarda una respuesta. null, undefined o '' la borran. */
function responder(sesion, idPregunta, valor) {
  if (valor === null || valor === undefined || valor === '') delete sesion.valores[idPregunta];
  else sesion.valores[idPregunta] = valor;
}

// ── Servicios realizados (ADR 0007) ────────────────────────────────────────────────────────
//
// Las preguntas de servicio y de quién atendió no se responden como las demás: se marcan uno o más
// servicios, y para cada uno, una o más profesionales. Viajan en `servicios_realizados`.

/** Qué preguntas son. Una definición guardada por el código anterior no trae `staff`. */
function idsRealizados(sesion) {
  var s = sesion.payload.staff || {};
  return { servicio: s.id_servicio || 'p_servicio', profesional: s.id_profesional || 'p_estilista' };
}

function opcionesDe(sesion, idPregunta) {
  return (sesion.preguntas[idPregunta] && sesion.preguntas[idPregunta].opciones) || [];
}

/** Todo el equipo, en el orden de la hoja: [{ id, etiqueta }]. */
function equipoDe(sesion) {
  return opcionesDe(sesion, idsRealizados(sesion).profesional);
}

/** Marca o desmarca un servicio. Desmarcarlo olvida quién lo hizo. */
function alternarServicio(sesion, servicio) {
  if (sesion.realizados[servicio]) delete sesion.realizados[servicio];
  else sesion.realizados[servicio] = {};
}

/** Marca o desmarca a una profesional en un servicio ya marcado. */
function alternarProfesional(sesion, servicio, profesional) {
  var quienes = sesion.realizados[servicio];
  if (!quienes) return;
  if (quienes[profesional]) delete quienes[profesional];
  else quienes[profesional] = true;
}

/** Lo marcado, en el orden de la hoja: [{ servicio, etiqueta, profesionales: [id] }]. */
function realizadosDe(sesion) {
  return opcionesDe(sesion, idsRealizados(sesion).servicio)
    .filter(function (o) { return sesion.realizados[o.id]; })
    .map(function (o) {
      var quienes = sesion.realizados[o.id];
      return {
        servicio: o.id,
        etiqueta: o.etiqueta,
        profesionales: equipoDe(sesion).filter(function (p) { return quienes[p.id]; }).map(function (p) { return p.id; }),
      };
    });
}

/** Ids de quienes atendieron la visita, en el orden de la hoja. */
function atendieron(sesion) {
  var realizados = realizadosDe(sesion);
  return equipoDe(sesion).map(function (p) { return p.id; }).filter(function (id) {
    return realizados.some(function (r) { return r.profesionales.indexOf(id) !== -1; });
  });
}

/**
 * Al menos un servicio, cada uno con quién lo hizo: sin eso el abandono y el rechazo no miden nada.
 * Si hay otras preguntas en la pantalla de staff, también son obligatorias.
 */
function staffCompleto(sesion) {
  var ids = idsRealizados(sesion);
  var realizados = realizadosDe(sesion);
  return realizados.length > 0 &&
    realizados.every(function (r) { return r.profesionales.length > 0; }) &&
    sesion.idsStaff.every(function (id) {
      return id === ids.servicio || id === ids.profesional || sesion.valores[id] !== undefined;
    });
}

/** «Siguiente» en la pantalla de staff: pasa a la pantalla de ventas. */
function irAVentas(sesion) {
  if (sesion.paso !== 'staff' || !staffCompleto(sesion)) return false;
  sesion.paso = 'ventas';
  return true;
}

/** «Atrás» en la pantalla de ventas. La clienta todavía no tiene el tablet: no se pierde nada. */
function volverAStaff(sesion) {
  if (sesion.paso !== 'ventas') return false;
  sesion.paso = 'staff';
  return true;
}

// ── Pantalla de ventas (E6b, ADR 0006) ─────────────────────────────────────────────────────
//
// La completa el equipo: si hubo upsale y si la clienta compró productos, qué ítems y quién vendió
// cada uno (puede ser alguien que no atendió). Los ítems vienen del payload (`ventas.servicios` y `ventas.productos`, solo activos). El tablet no
// manda el Sí/No: «No» es no mandar ítems de ese tipo.

var TIPOS_VENTA = ['upsale', 'pedida'];

/** Ítems de cada grilla: upsale = servicios (primero los realizados) y después productos; venta pedida = productos. */
function itemsVentas(sesion) {
  var v = sesion.payload.ventas || {};
  function de(lista, categoria) {
    return (lista || []).map(function (x) { return { categoria: categoria, id: x.id, etiqueta: x.etiqueta }; });
  }
  var servicios = de(v.servicios, 'servicio');
  function hecho(x) { return !!sesion.realizados[x.id]; }
  return {
    upsale: servicios.filter(hecho).concat(servicios.filter(function (x) { return !hecho(x); }), de(v.productos, 'producto')),
    pedida: de(v.productos, 'producto'),
  };
}

/** Tipos que se preguntan: un tipo sin ítems en el catálogo no tiene nada que marcar. */
function tiposVentaVisibles(sesion) {
  var items = itemsVentas(sesion);
  return TIPOS_VENTA.filter(function (t) { return items[t].length > 0; });
}

function claveVenta(tipo, categoria, item) {
  return tipo + '|' + categoria + '|' + item;
}

/** Sí o No. Pasar a No borra lo marcado de ese tipo. */
function marcarHubo(sesion, tipo, hubo) {
  if (TIPOS_VENTA.indexOf(tipo) === -1) return;
  sesion.ventas[tipo] = !!hubo;
  if (!hubo) {
    Object.keys(sesion.marcados).forEach(function (k) { if (k.indexOf(tipo + '|') === 0) delete sesion.marcados[k]; });
  }
}

/** Marca o desmarca un ítem. Solo con Sí y solo un ítem de la grilla de ese tipo. */
function alternarItem(sesion, tipo, categoria, item) {
  if (sesion.ventas[tipo] !== true) return false;
  var existe = (itemsVentas(sesion)[tipo] || []).some(function (x) { return x.categoria === categoria && x.id === item; });
  if (!existe) return false;
  var k = claveVenta(tipo, categoria, item);
  if (k in sesion.marcados) delete sesion.marcados[k];
  else sesion.marcados[k] = '';
  return true;
}

function itemMarcado(sesion, tipo, categoria, item) {
  return claveVenta(tipo, categoria, item) in sesion.marcados;
}

/** Anota quién vendió un ítem marcado: cualquiera del equipo, una sola. */
function elegirVendedora(sesion, tipo, categoria, item, profesional) {
  var k = claveVenta(tipo, categoria, item);
  if (!(k in sesion.marcados) || !equipoDe(sesion).some(function (p) { return p.id === profesional; })) return false;
  sesion.marcados[k] = profesional;
  return true;
}

/**
 * Quién vendió un ítem: la elegida o, si nadie eligió y atendió una sola persona, ella. Se calcula
 * cada vez: si al volver atrás cambia quién atendió, la premarcada cambia también.
 */
function vendedoraDe(sesion, tipo, categoria, item) {
  var elegida = sesion.marcados[claveVenta(tipo, categoria, item)];
  if (elegida) return elegida;
  var quienes = atendieron(sesion);
  return quienes.length === 1 ? quienes[0] : '';
}

/** El equipo para elegir vendedora: primero quienes atendieron. */
function equipoParaVender(sesion) {
  var quienes = atendieron(sesion);
  function atendio(p) { return quienes.indexOf(p.id) !== -1; }
  return equipoDe(sesion).filter(atendio).concat(equipoDe(sesion).filter(function (p) { return !atendio(p); }));
}

/** Etiquetas de los servicios marcados como upsale que no están entre los realizados. */
function upsalesSinRealizar(sesion) {
  return itemsVentas(sesion).upsale.filter(function (x) {
    return x.categoria === 'servicio' && itemMarcado(sesion, 'upsale', 'servicio', x.id) && !sesion.realizados[x.id];
  }).map(function (x) { return x.etiqueta; });
}

// ── Filtro de productos ────────────────────────────────────────────────────────────────────
//
// Se abre a pantalla completa desde la pantalla de ventas, para un tipo de venta a la vez. Marca y
// tipo de producto vienen escritos a mano en la hoja; aquí se comparan sin tildes ni mayúsculas.

var SIN_MARCA = 'Sin marca';
var SIN_TIPO = 'Otros';

function normalizarTexto(texto) {
  return String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');
}

/** Abre el filtro, limpio. Solo con Sí en ese tipo de venta. */
function abrirFiltro(sesion, venta) {
  if (sesion.paso !== 'ventas' || sesion.ventas[venta] !== true) return false;
  sesion.filtro = { venta: venta, busqueda: '', marca: '', tipo: '' };
  return true;
}

function cerrarFiltro(sesion) {
  sesion.filtro = null;
}

function buscarEnFiltro(sesion, texto) {
  sesion.filtro.busqueda = texto;
}

/** Pone una marca o un tipo (`campo`), en lugar del que hubiera. Tocar el activo lo quita. */
function alternarFiltro(sesion, campo, clave) {
  sesion.filtro[campo] = sesion.filtro[campo] === clave ? '' : clave;
}

function quitarFiltros(sesion) {
  sesion.filtro.busqueda = '';
  sesion.filtro.marca = '';
  sesion.filtro.tipo = '';
}

function productosDe(sesion) {
  return (sesion.payload.ventas && sesion.payload.ventas.productos || []).map(function (x) {
    return { id: x.id, etiqueta: x.etiqueta, marca: x.marca || SIN_MARCA, tipo: x.tipo || SIN_TIPO };
  });
}

/** Productos marcados de un tipo de venta, sin importar el filtro. */
function productosElegidos(sesion, venta) {
  return productosDe(sesion).filter(function (x) { return itemMarcado(sesion, venta, 'producto', x.id); });
}

/**
 * Lo que muestra el filtro: los productos que pasan y los botones de marca y de tipo.
 * Cada botón es { clave, etiqueta, cuantos, activo }; `cuantos` es lo que quedaría al tocarlo, con
 * la búsqueda y el otro filtro puestos. Los que quedarían en cero no salen, salvo el activo.
 */
function vistaFiltro(sesion) {
  var f = sesion.filtro;
  var palabras = normalizarTexto(f.busqueda).split(' ');
  var encontrados = productosDe(sesion).filter(function (x) {
    var texto = normalizarTexto(x.etiqueta + ' ' + x.marca + ' ' + x.tipo);
    return palabras.every(function (p) { return texto.indexOf(p) !== -1; });
  });
  function pasa(x, campo) { return !f[campo] || normalizarTexto(x[campo]) === f[campo]; }

  function botones(campo, otro, ultimo) {
    var porClave = {};
    productosDe(sesion).forEach(function (x) {
      var clave = normalizarTexto(x[campo]);
      if (!porClave[clave]) porClave[clave] = { clave: clave, etiqueta: x[campo], cuantos: 0, activo: f[campo] === clave };
    });
    encontrados.forEach(function (x) { if (pasa(x, otro)) porClave[normalizarTexto(x[campo])].cuantos++; });
    var claveUltimo = normalizarTexto(ultimo);
    return Object.keys(porClave).sort(function (a, b) {
      if (a === claveUltimo || b === claveUltimo) return a === claveUltimo ? 1 : -1;
      return a < b ? -1 : 1;
    }).map(function (k) { return porClave[k]; }).filter(function (b) { return b.cuantos || b.activo; });
  }

  return {
    productos: encontrados.filter(function (x) { return pasa(x, 'marca') && pasa(x, 'tipo'); }),
    marcas: botones('marca', 'tipo', SIN_MARCA),
    tipos: botones('tipo', 'marca', SIN_TIPO),
    hayFiltros: !!(f.busqueda || f.marca || f.tipo),
  };
}

/** Cada tipo que se pregunta tiene Sí o No, y con Sí, al menos un ítem marcado y todos con su vendedora. */
function ventasCompletas(sesion) {
  return tiposVentaVisibles(sesion).every(function (t) {
    if (sesion.ventas[t] === null) return false;
    var suyas = ventasDe(sesion).filter(function (v) { return v.tipo === t; });
    return sesion.ventas[t] === false || (suyas.length > 0 && suyas.every(function (v) { return v.vendedora; }));
  });
}

/** Lo marcado, en el orden de las grillas: upsale primero. */
function ventasDe(sesion) {
  var items = itemsVentas(sesion);
  var salida = [];
  TIPOS_VENTA.forEach(function (t) {
    items[t].forEach(function (x) {
      if (!itemMarcado(sesion, t, x.categoria, x.id)) return;
      salida.push({ tipo: t, categoria: x.categoria, item: x.id, vendedora: vendedoraDe(sesion, t, x.categoria, x.id) });
    });
  });
  return salida;
}

/** «Entregar a la clienta», en la pantalla de ventas. El id_envio se fija aquí. */
function entregar(sesion, idEnvio) {
  if (sesion.paso !== 'ventas' || !staffCompleto(sesion) || !ventasCompletas(sesion) || !sesion.pantallas.clienta.length) return false;
  sesion.id_envio = idEnvio;
  sesion.paso = 'clienta';
  sesion.indice = 0;
  return true;
}

function pantallaActual(sesion) {
  return sesion.paso === 'staff' ? sesion.pantallas.staff : sesion.pantallas.clienta[sesion.indice];
}

function indicador(sesion) {
  return (sesion.indice + 1) + ' de ' + sesion.pantallas.clienta.length;
}

function esUltima(sesion) {
  return sesion.indice === sesion.pantallas.clienta.length - 1;
}

function siguiente(sesion) {
  if (sesion.paso !== 'clienta' || esUltima(sesion)) return false;
  sesion.indice++;
  return true;
}

/** Atrás solo entre pantallas de la clienta: nunca vuelve a la de staff. */
function atras(sesion) {
  if (sesion.paso !== 'clienta' || sesion.indice === 0) return false;
  sesion.indice--;
  return true;
}

function respuestasDe(sesion, ids) {
  var config = sesion.payload.config || {};
  var salida = [];
  ids.forEach(function (id) {
    var v = sesion.valores[id];
    if (v === undefined) return;
    var q = sesion.preguntas[id];
    if (q && (q.tipo === 'texto_largo' || q.tipo === 'texto_corto')) {
      v = String(v).trim().slice(0, maxLargo(q, config));
      if (!v) return;
    }
    salida.push({ id_pregunta: id, valor: v });
  });
  return salida;
}

/**
 * Cuerpo del POST, sin el secreto: el secreto se agrega al mandar (mandarEnvio), así lo que
 * queda en la cola sirve aunque después se cambie el secreto con ?configurar=1.
 * En un abandono o un rechazo viajan solo las preguntas de staff. Los servicios y las ventas viajan siempre.
 */
function armarEnvio(sesion, estado) {
  var ids = idsDePantalla(sesion.pantallas.staff);
  if (estado === 'ok') sesion.pantallas.clienta.forEach(function (p) { ids = ids.concat(idsDePantalla(p)); });
  return {
    id_envio: sesion.id_envio,
    version_encuesta: sesion.payload.version_encuesta,
    origen: 'tablet',
    estado: estado,
    respuestas: respuestasDe(sesion, ids),
    servicios_realizados: realizadosDe(sesion).map(function (r) {
      return { servicio: r.servicio, profesionales: r.profesionales };
    }),
    ventas: ventasDe(sesion),
  };
}

/**
 * «Enviar». Devuelve el envío la primera vez y null en adelante: un doble toque no puede
 * armar dos envíos. Si aun así el mismo id_envio llega dos veces, el backend lo ignora.
 */
function confirmarEnvio(sesion) {
  if (sesion.paso !== 'clienta') return null;
  sesion.paso = 'enviando';
  return armarEnvio(sesion, 'ok');
}

/** Venció la inactividad. Solo hay abandono si la clienta ya tenía el tablet. */
function abandonar(sesion) {
  if (sesion.paso !== 'clienta') return null;
  sesion.paso = 'enviando';
  return armarEnvio(sesion, 'abandonado');
}

/** «No quiso responder», en la pantalla de ventas. También fija su id_envio. */
function rechazar(sesion, idEnvio) {
  if (sesion.paso !== 'ventas' || !staffCompleto(sesion) || !ventasCompletas(sesion)) return null;
  sesion.id_envio = idEnvio;
  sesion.paso = 'enviando';
  return armarEnvio(sesion, 'rechazo');
}

/**
 * Una versión nueva de la encuesta se aplica solo en la pantalla de staff y antes de que la
 * profesional toque algo: las preguntas no cambian bajo las manos de nadie.
 */
function puedeCambiarVersion(sesion) {
  return sesion.paso === 'staff' && !Object.keys(sesion.valores).length && !Object.keys(sesion.realizados).length;
}

// Lo que GitHub Pages deja en caché del navegador (max-age=600): antes de eso, recargar de nuevo
// puede traer otra vez la página vieja.
var ESPERA_ENTRE_RECARGAS_MS = 10 * 60 * 1000;

/**
 * Si el tablet debe recargar la página para tomar código nuevo de la encuesta (no la definición:
 * esa entra sola, ver puedeCambiarVersion).
 *
 * `propia` es el código con que se cargó esta página (el sello de index.html) y `publicada` el que
 * dice version.json ahora. Sin sello (npm run dev) nunca recarga. Solo en la pantalla de staff sin
 * tocar, y no antes de ESPERA_ENTRE_RECARGAS_MS desde la última recarga (`ultimaRecarga`, en ms),
 * para no recargar en bucle si GitHub Pages todavía entrega la página vieja.
 */
function debeRecargarCodigo(o) {
  if (!o.propia || !o.publicada || o.propia === o.publicada) return false;
  if (!puedeCambiarVersion(o.sesion)) return false;
  if (o.ultimaRecarga && o.ahora - o.ultimaRecarga < ESPERA_ENTRE_RECARGAS_MS) return false;
  return true;
}

// ── Envío al backend, reintento y cola ─────────────────────────────────────────────────────
//
// deps = { post(texto) → Promise<objeto JSON>, almacen (localStorage), secreto }.
// `post` lanza si falla la red o la respuesta no es JSON.

/**
 * Qué hacer con la respuesta del POST:
 *   ok        llegó (también si era un duplicado)
 *   reintentar falla pasajera: red, lock ocupado, backend sin definición todavía
 *   secreto   el backend respondió {ok:false} sin detalle: el secreto no coincide
 *   descartar rechazo definitivo (formato, versión…): reintentarlo daría lo mismo; queda en _Log
 */
function clasificar(respuesta) {
  if (!respuesta || typeof respuesta !== 'object') return 'reintentar';
  if (respuesta.ok === true) return 'ok';
  if (respuesta.reintentar || respuesta.error === 'sin_definicion') return 'reintentar';
  if (!respuesta.error) return 'secreto';
  return 'descartar';
}

function intentar(envio, deps) {
  var cuerpo = { secreto: deps.secreto };
  Object.keys(envio).forEach(function (k) { cuerpo[k] = envio[k]; });
  return Promise.resolve()
    .then(function () { return deps.post(JSON.stringify(cuerpo)); })
    .then(clasificar, function () { return 'reintentar'; });
}

/**
 * Manda un envío: si falla por algo pasajero, reintenta una vez; si vuelve a fallar, lo deja
 * en la cola para la próxima carga. No es modo sin conexión: es no perder una respuesta
 * cuando el internet pestañea. Devuelve 'ok', 'encolado', 'secreto' o 'descartado'.
 */
function mandarEnvio(envio, deps) {
  return intentar(envio, deps)
    .then(function (r) { return r === 'reintentar' ? intentar(envio, deps) : r; })
    .then(function (r) {
      if (r === 'ok') {
        quitarDeCola(deps.almacen, envio.id_envio);
        deps.almacen.removeItem(CLAVES.secretoRechazado);
        return 'ok';
      }
      if (r === 'descartar') {
        quitarDeCola(deps.almacen, envio.id_envio);
        return 'descartado';
      }
      encolar(deps.almacen, envio);
      if (r === 'secreto') {
        deps.almacen.setItem(CLAVES.secretoRechazado, '1');
        return 'secreto';
      }
      return 'encolado';
    });
}

/**
 * Reintenta lo que quedó en la cola, un intento por envío. Si el secreto es rechazado se
 * detiene: los demás fallarían igual. Devuelve { enviados, pendientes }.
 */
function vaciarCola(deps) {
  var pendientes = leerCola(deps.almacen);
  var enviados = 0;
  var i = 0;
  function proximo() {
    if (i >= pendientes.length) return Promise.resolve();
    var envio = pendientes[i++];
    return intentar(envio, deps).then(function (r) {
      if (r === 'ok' || r === 'descartar') {
        quitarDeCola(deps.almacen, envio.id_envio);
        if (r === 'ok') {
          enviados++;
          deps.almacen.removeItem(CLAVES.secretoRechazado);
        }
      }
      if (r === 'secreto') {
        deps.almacen.setItem(CLAVES.secretoRechazado, '1');
        return;
      }
      return proximo();
    });
  }
  return proximo().then(function () {
    return { enviados: enviados, pendientes: leerCola(deps.almacen).length };
  });
}

function leerCola(almacen) {
  try {
    var cola = JSON.parse(almacen.getItem(CLAVES.cola) || '[]');
    return Array.isArray(cola) ? cola : [];
  } catch (e) {
    return [];
  }
}

function encolar(almacen, envio) {
  var cola = leerCola(almacen).filter(function (e) { return e.id_envio !== envio.id_envio; });
  cola.push(envio);
  almacen.setItem(CLAVES.cola, JSON.stringify(cola));
}

function quitarDeCola(almacen, idEnvio) {
  var cola = leerCola(almacen);
  var resto = cola.filter(function (e) { return e.id_envio !== idEnvio; });
  if (resto.length !== cola.length) almacen.setItem(CLAVES.cola, JSON.stringify(resto));
}

function secretoRechazado(almacen) {
  return almacen.getItem(CLAVES.secretoRechazado) === '1';
}
