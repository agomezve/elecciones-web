// Adaptador de la web de resultados provisionales del Ministerio del Interior (resultados.29neleccionesgenerales.es).
//
// Formato visto el 28-nov-2026 en su API pública (la misma que usa su web; responde 403 sin un User-Agent de navegador):
//   /backend-difu/scope/data/getScopeData/{scopeId}/{orden}/{eleccion}/{momento}/1/{nivel}
//     scopeId de España = 00000000000000000000000b, orden 1 + elección 2 = Congreso, momento 1 = noche electoral,
//     nivel 30 = provincias → { scope: {…España…}, mapa: [52 provincias] }.
//     Cada provincia: codigo (INE), nombre, censoNoche, escrutinio { porcMesasEscrutadas, censoNocheEscrutado,
//     votosTotales, votosBlancos, votosNulos, partidos: [{ codigo, votos, cargos }] }, con { pro, def } en cada cifra
//     (pro = provisional, lo que se difunde esa noche). Trae también escrutinioAnt[0] (2023) con la misma forma.
//   /backend-difu/nomenclator/getPartidosColorAgrup → por convocatoria, código de candidatura → { nombre, siglas, agrupacion }.
//
// Devuelve, por slug de provincia (los de src/data/provincias.json):
//   { escrutado, censo, censoEscrutado?, votantes, blancos, nulos, partidos: [{ siglas, familia?, votos, escanos }] }
// Las siglas se cambian por las de la lista del BOE de esa provincia cuando se reconocen, para que escrutinio.mjs
// sepa a qué partido de la web pertenecen.

const ESPANA = '00000000000000000000000b';
const CONGRESO = { orden: 1, eleccion: 2 };
const NOCHE = 1;
const PROVINCIAS = 30;
const CABECERAS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  Accept: 'application/json',
};

const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');

async function json(url) {
  const r = await fetch(url, { headers: CABECERAS, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`Interior respondió ${r.status} en ${url}`);
  return r.json();
}

let catalogo = null;
async function leerCatalogo(origen) {
  if (catalogo) return catalogo;
  const d = await json(`${origen}/backend-difu/nomenclator/getPartidosColorAgrup`);
  catalogo = d.elecciones.find((e) => e.eleccion === CONGRESO.eleccion)?.convocatoria ?? {};
  return catalogo;
}

/** Provincia de la web para un ámbito de Interior («ALACANT/ALICANTE», «A CORUÑA»…). */
function provinciaDe(ambito, provincias) {
  const nombres = [ambito.nombre, ...ambito.nombre.split('/')].map(norm);
  return provincias.find((p) => [p.nombre, ...p.nombre.split('/')].map(norm).some((n) => nombres.includes(n)));
}

/**
 * @param {string} url  la web de Interior (basta el origen: https://resultados.29neleccionesgenerales.es)
 * @param {object[]} provincias  src/data/provincias.json
 * @param {{ anterior?: boolean }} opciones  anterior: usa los datos de 2023 que trae la misma respuesta (para probar)
 */
export async function leerInterior(url, provincias, { anterior = false } = {}) {
  const origen = new URL(url).origin;
  const cat = await leerCatalogo(origen);
  const d = await json(`${origen}/backend-difu/scope/data/getScopeData/${ESPANA}/${CONGRESO.orden}/${CONGRESO.eleccion}/${NOCHE}/1/${PROVINCIAS}`);
  if (!Array.isArray(d.mapa) || d.mapa.length === 0) throw new Error('Interior no ha devuelto provincias (mapa vacío).');

  const conv = anterior ? '07-23' : '11-26';
  const partidosCat = cat[conv]?.partidos ?? {};

  // 1.ª pasada: siglas que casan con las listas del BOE → a qué partido de la web pertenece cada «agrupación» de Interior.
  const filas = [];
  const agrupFamilia = new Map();
  for (const ambito of d.mapa) {
    const p = provinciaDe(ambito, provincias);
    if (!p) {
      console.warn(`Provincia de Interior sin casar: ${ambito.codigo} ${ambito.nombre}`);
      continue;
    }
    const e = anterior ? (ambito.escrutinioAnt ?? ambito.escrutinio?.escrutinioAnt)?.find((x) => x.convocatoria === conv) : ambito.escrutinio;
    if (!e) continue;
    const listas = anterior ? [] : p.listas;
    const partidos = (e.partidos ?? []).map((x) => {
      const info = partidosCat[x.codigo] ?? {};
      const siglas = info.siglas ?? String(x.codigo);
      const n = norm(siglas);
      const lista =
        listas.find((l) => norm(l.siglas) === n) ??
        listas.find((l) => n.length >= 3 && (norm(l.siglas).startsWith(n) || n.startsWith(norm(l.siglas))));
      if (lista?.familia && info.agrupacion != null) agrupFamilia.set(info.agrupacion, lista.familia);
      return { siglas, nombre: info.nombre, agrupacion: info.agrupacion, lista, votos: x.votos?.pro ?? 0, escanos: x.cargos?.pro ?? 0 };
    });
    filas.push({ p, ambito, e, partidos });
  }

  // 2.ª pasada: lo que no casó por siglas (PSC, «FA», «PAZ,CASA Y TRABAJO»…) se busca por su agrupación o por el nombre.
  const crudo = {};
  for (const { p, ambito, e, partidos } of filas) {
    const listas = anterior ? [] : p.listas;
    const fila = {
      // Interior da como «Totalizado» el % del censo escrutado, no el de mesas.
      escrutado: e.porcCensoNocheEscrutado?.pro ?? e.porcMesasEscrutadas?.pro ?? 0,
      censo: ambito.censoNoche || ambito.censoINE,
      votantes: e.votosTotales?.pro ?? 0,
      blancos: e.votosBlancos?.pro ?? 0,
      nulos: e.votosNulos?.pro ?? 0,
      partidos: partidos.map((x) => {
        let lista = x.lista;
        if (!lista && x.agrupacion != null && agrupFamilia.has(x.agrupacion)) {
          lista = listas.find((l) => l.familia === agrupFamilia.get(x.agrupacion));
        }
        if (!lista && x.nombre) {
          const nn = norm(x.nombre);
          lista = listas.find((l) => norm(l.siglas).length >= 3 && nn.includes(norm(l.siglas)));
        }
        // Si la candidatura no está en las listas de la provincia (p. ej. FA o Podemos en Málaga), va el partido de su agrupación.
        const familia = lista?.familia ?? (x.agrupacion != null ? agrupFamilia.get(x.agrupacion) : undefined);
        return { siglas: lista?.siglas ?? x.siglas, ...(familia ? { familia } : {}), votos: x.votos, escanos: x.escanos };
      }),
    };
    // Siempre, aunque sea 0: si falta, la participación se calcularía sobre todo el censo de la provincia.
    fila.censoEscrutado = e.censoNocheEscrutado?.pro ?? 0;
    crudo[p.slug] = fila;
  }
  return crudo;
}
