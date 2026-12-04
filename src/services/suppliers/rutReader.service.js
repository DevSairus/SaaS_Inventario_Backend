// backend/src/services/suppliers/rutReader.service.js
//
// Lectura del RUT (formulario 001 de la DIAN) para crear un proveedor o un
// cliente, o para el perfil tributario de la propia empresa: el usuario sube
// el PDF o una foto y se devuelven los campos del formulario ya llenos
// (mapRutToSupplier / mapRutToCustomer / mapRutToTenantProfile). No guarda
// nada: el usuario revisa y guarda.
//
// El texto lo saca el servicio OCR propio (services/ocr/ocrClient.js:
// pdfplumber para el PDF que descarga la DIAN, Tesseract para fotos), igual
// que la factura de energía del cotizador solar; parseRutText arma los campos
// a partir de las etiquetas de las casillas. Con el PDF de la DIAN la lectura
// es exacta; con fotos depende de la nitidez (lo que no se lea queda vacío).
//
// Correspondencia de responsabilidades (casilla 53 del RUT) con los datos del
// proveedor:
//   47 Régimen Simple → tax_regime 'simple'; 48 responsable de IVA → 'comun';
//   49 no responsable de IVA → 'no_responsable';
//   13 gran contribuyente → O-13 + retention_config.is_gran_contribuyente;
//   15 autorretenedor → O-15 + retention_config.is_autoretenedor;
//   23 agente de retención en IVA → O-23; 47 → O-47; sin ninguna → R-99-PN.

const ACCEPTED = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

function computeNitCheckDigit(nit) {
  const weights = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  const digits = String(nit).replace(/\D/g, '').split('').reverse();
  const sum = digits.reduce((acc, d, i) => acc + Number(d) * weights[i], 0);
  const mod = sum % 11;
  return mod < 2 ? mod : 11 - mod;
}

const digits = (v) => (v == null ? '' : String(v).replace(/\D/g, ''));
const clean = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());
const LOWER_WORDS = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e']);
const titleCase = (s) => clean(s).toLowerCase().split(' ')
  .map((w, i) => (i > 0 && LOWER_WORDS.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');

// Etiqueta de casilla del formulario ("35. Razón social", "41. Dirección principal"…).
const LABEL_RE = /^\s*\d{1,3}\s*[.,;:]\s+[A-Za-zÁÉÍÓÚÑáéíóúñ]/;
const spacedDigits = (s) => String(s || '').replace(/\s+/g, '');
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

// Partículas de apellidos compuestos: con ellas no se puede saber dónde
// termina el apellido, así que el nombre queda en el orden del RUT.
const NAME_PARTICLES = new Set(['DE', 'DEL', 'LA', 'LAS', 'LOS', 'Y', 'VAN', 'VON', 'SAN', 'MC']);

/**
 * El RUT trae "apellido1 apellido2 nombre1 otros" en un solo renglón (el texto
 * no conserva las columnas). Lo pasa a "nombres apellidos", que es como se
 * guarda first_name + last_name. sure = false cuando el orden es dudoso.
 */
function orderPersonName(raw) {
  const tokens = clean(raw).split(' ').filter(Boolean);
  if (tokens.length < 2 || tokens.length > 4 || tokens.some((t) => NAME_PARTICLES.has(fold(t)))) {
    return { name: tokens.join(' '), sure: false };
  }
  if (tokens.length === 2) return { name: `${tokens[1]} ${tokens[0]}`, sure: true };
  if (tokens.length === 4) return { name: `${tokens[2]} ${tokens[3]} ${tokens[0]} ${tokens[1]}`, sure: true };
  // 3 palabras: lo común es dos apellidos y un nombre.
  return { name: `${tokens[2]} ${tokens[0]} ${tokens[1]}`, sure: false };
}

// Responsabilidades del RUT por su descripción (más confiable que el número
// cuando el RUT es un escaneo: Tesseract lee mal la fila de códigos y a veces
// el número de la descripción, ej. "5 -/Informante…" por 55). El orden importa.
const RESPONSIBILITY_TEXT = [
  [/NO RESPONSABLE/, '49'],
  [/REGIMEN SIMPLE/, '47'],
  [/RETENCION EN LA FUENTE EN EL IMPUESTO SOBRE LAS VENTAS|RETENCION EN LA FUENTE EN EL IVA/, '09'],
  [/TITULO DE RENTA/, '07'],
  [/REGIMEN (TRIBUTARIO )?ESPECIAL/, '04'],
  [/RENTA Y COMPL|REGIMEN ORDINAR/, '05'],
  [/OBLIGADO ADUANERO/, '10'],
  [/GRAN CONTRIBUYENTE/, '13'],
  [/INFORMANTE DE EXOGENA/, '14'],
  [/AUTORRETENEDOR/, '15'],
  [/NACIONAL AL CONSUMO/, '33'],
  [/LLEVAR CONTABILIDAD/, '42'],
  [/VENTAS\s*-?\s*IVA|IMPUESTO SOBRE LAS VENTAS/, '48'],
  [/FACTURADOR/, '52'],
  [/BENEFICIARIOS FINALES/, '55'],
];

// Ruido típico de Tesseract en las casillas: bordes leídos como | [ ] { }.
const stripBoxes = (s) => String(s || '').replace(/[|[\]{}]/g, ' ').replace(/\s+/g, ' ').trim();
// "24, Tipo de…" / "44; Teléfono" → "24. Tipo de…" (Tesseract lee el punto como coma).
const normalizeLabels = (s) => s.replace(/(^|\s)(\d{1,3})\s*[,;:]\s+(?=[A-Za-zÁÉÍÓÚÑáéíóúñ])/g, '$1$2. ');

/**
 * NIT y DV a partir de los dígitos de la casilla 5-6 (vienen juntos). Se toma
 * el corte que cuadra con el cálculo del DV; si ninguno cuadra (el escaneo
 * leyó mal algún dígito), 9 dígitos para persona jurídica y el DV calculado.
 */
function splitNitDv(digitsRun, isCompany) {
  const d = String(digitsRun || '');
  if (d.length < 6) return { nit: d || null, dv: null, verified: false };
  // Empresas: el NIT es de 9 dígitos. Personas: todos los dígitos menos el DV
  // (o uno menos si el escaneo metió un dígito de ruido). Cortes más cortos
  // no se aceptan: alguno "cuadraría" con el DV por casualidad (1 de cada 11).
  const lengths = isCompany ? [9] : [d.length - 1, d.length - 2];
  for (const len of lengths) {
    if (len < 6 || len > 10 || len >= d.length) continue;
    const nit = d.slice(0, len);
    if (String(computeNitCheckDigit(nit)) === d[len]) return { nit, dv: d[len], verified: true };
  }
  const len = isCompany && d.length >= 9 ? 9 : d.length - 1;
  const nit = d.slice(0, len);
  return { nit, dv: String(computeNitCheckDigit(nit)), verified: false };
}

/**
 * Lee las casillas del RUT a partir del texto del OCR. Sirve para los dos
 * casos del servicio OCR: el PDF de la DIAN (texto nativo de pdfplumber,
 * dígitos separados por espacio) y el escaneo o la foto (Tesseract: etiquetas
 * con coma, bordes como |, dígitos pegados o mal leídos). Solo usa la hoja 1.
 * Devuelve el objeto que espera mapRutToSupplier; lo que no lea queda en null.
 */
function parseRutText(text) {
  const all = String(text || '');
  // Solo la hoja 1 (la 2 y la 3 repiten el NIT y traen otras casillas).
  const page1 = all.split(/P[aá]gina\s+2\s+de|Hoja\s+2\b/i)[0];
  const lines = page1.split(/\r?\n/).map((l) => normalizeLabels(stripBoxes(l))).filter(Boolean);
  const F = lines.map(fold);
  const find = (re, from = 0) => { for (let i = from; i < F.length; i += 1) if (re.test(F[i])) return i; return -1; };
  const isHeading = (i) => LABEL_RE.test(lines[i]) || /^(IDENTIFICACION|UBICACION|CLASIFICACION|LUGAR DE EXPEDICION|RESPONSABILIDADES)\b/.test(F[i]);
  // Valor = la línea siguiente a la etiqueta, si no es otra etiqueta (una
  // casilla vacía "salta" a la siguiente etiqueta).
  const valueAfter = (re) => {
    const i = find(re);
    if (i < 0 || i + 1 >= lines.length || isHeading(i + 1)) return null;
    return lines[i + 1];
  };

  const r = {
    es_rut: /REGISTRO UNICO TRIBUTARIO|NUMERO DE IDENTIFICACION TRIBUTARIA/.test(fold(page1)),
    nit: null, dv: null, dv_calculado: false, tipo_contribuyente: null, tipo_documento: null, numero_identificacion: null,
    nombre_completo: null, razon_social: null, nombre_comercial: null,
    pais: null, departamento: null, departamento_codigo: null, municipio: null, municipio_codigo: null,
    direccion: null, correo: null, codigo_postal: null, telefono_1: null, telefono_2: null,
    actividad_principal_ciiu: null, responsabilidades: [], observaciones: null,
  };

  // 24. Tipo de contribuyente (25/26 en la misma línea para personas naturales).
  const typeLine = valueAfter(/^24\. TIPO DE CONTRIBUYENTE/);
  const typeText = fold(typeLine || '') + ' ' + fold(lines.slice(0, 40).join(' '));
  if (/PERSONA JURIDICA/.test(typeText)) r.tipo_contribuyente = 'persona_juridica';
  else if (/PERSONA NATURAL/.test(typeText)) r.tipo_contribuyente = 'persona_natural';
  if (typeLine) {
    const doc = fold(typeLine).match(/(CEDULA DE CIUDADANIA|CEDULA DE EXTRANJERIA|PASAPORTE|TARJETA DE IDENTIDAD)\s+((?:\d\s?){2})\s+((?:\d\s?){5,15})/);
    if (doc) { r.tipo_documento = spacedDigits(doc[2]); r.numero_identificacion = spacedDigits(doc[3]); }
  }

  // 35. Razón social; 31-34. Apellidos y nombres (solo letras: un renglón con
  // dígitos o con otra etiqueta no es un nombre).
  r.razon_social = valueAfter(/^35\. RAZON SOCIAL/);
  if (r.razon_social && !/[A-Za-zÁÉÍÓÚÑ]{2}/.test(r.razon_social)) r.razon_social = null;
  const names = valueAfter(/^31\. PRIMER APELLIDO/);
  if (names && /^[A-Za-zÁÉÍÓÚÑÜáéíóúñü .'-]+$/.test(names) && names.trim().split(' ').length >= 2) r.nombre_completo = names;
  if (!r.tipo_contribuyente && r.razon_social) r.tipo_contribuyente = 'persona_juridica';
  const trade = valueAfter(/^36\. NOMBRE COMERCIAL/);
  if (trade && /[A-Za-zÁÉÍÓÚÑ]{2}/.test(trade)) r.nombre_comercial = trade;

  // 5. NIT y 6. DV: los dígitos antes del primer texto (la dirección seccional).
  const nitLine = valueAfter(/^5\. NUMERO DE IDENTIFICACION TRIBUTARIA/);
  if (nitLine) {
    const run = spacedDigits((nitLine.match(/^[\d\s.,]+/) || [''])[0].replace(/[.,]/g, ' '));
    const { nit, dv, verified } = splitNitDv(run, r.tipo_contribuyente === 'persona_juridica');
    r.nit = nit; r.dv = dv; r.dv_calculado = !verified && Boolean(dv);
  }

  // 38-40. País (código 3), departamento (código 2), municipio (código 3).
  const loc = valueAfter(/^38\. PAIS/);
  const m = loc && loc.match(/^(.+?)\s+((?:\d\s?){3})\s+(.+?)\s+((?:\d\s?){2})\s+(.+?)\s+((?:\d\s?){3})$/);
  if (m) {
    r.pais = m[1]; r.departamento = m[3]; r.departamento_codigo = spacedDigits(m[4]);
    r.municipio = m[5]; r.municipio_codigo = spacedDigits(m[6]);
  } else if (loc) {
    r.observaciones = 'No se pudo separar país, departamento y municipio: elija el municipio a mano.';
  }

  r.direccion = valueAfter(/^41\. DIRECCION PRINCIPAL/);
  const mail = page1.match(/[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/i);
  if (mail) r.correo = mail[0];

  // 43. Código postal, 44. Teléfono 1, 45. Teléfono 2 (en el mismo renglón).
  const telIdx = find(/43\. CODIGO POSTAL|44\. TELEF/);
  if (telIdx >= 0) {
    const tl = F[telIdx];
    const grab = (re, min, max) => {
      const g = tl.match(re);
      const d = g ? spacedDigits(g[1]) : '';
      return d.length >= min && d.length <= max ? d : null;
    };
    r.codigo_postal = grab(/43\. CODIGO POSTAL\s+([\d\s]+?)\s*(?=44\.|$)/, 6, 6);
    r.telefono_1 = grab(/44\. TELEF\S*\s*1\s+([\d\s]+?)\s*(?=45\.|$)/, 7, 10);
    r.telefono_2 = grab(/45\. TELEF\S*\s*2\s+([\d\s]+?)\s*$/, 7, 10);
  }

  // 46. Código CIIU de la actividad principal: primeros 4 dígitos del renglón de valores.
  const ciiuIdx = find(/46\. CODIGO/);
  if (ciiuIdx >= 0 && lines[ciiuIdx + 1]) {
    const d = lines[ciiuIdx + 1].replace(/\D/g, '');
    if (d.length >= 4) r.actividad_principal_ciiu = d.slice(0, 4);
  }

  // 53. Responsabilidades: los renglones "NN - descripción" (pueden venir dos
  // columnas en un renglón). Se identifica cada una por su descripción; si no
  // se reconoce, por su número. Sin descripciones, los pares de dígitos de
  // "53. Código 4 2 4 7 4 8".
  const start = find(/RESPONSABILIDADES, CALIDADES Y ATRIBUTOS/);
  const end = start >= 0 ? find(/USUARIOS ADUANEROS|USUAI|EXPORTADORES|^IMPORTANTE/, start + 1) : -1;
  const codes = new Set();
  if (start >= 0) {
    const region = lines.slice(start + 1, end > start ? end : start + 20);
    const SEG = /(?:^|\s)(\d{1,2})\s*\.?\s*[-–]+[\s\-–/.]*([A-Za-zÁÉÍÓÚÑáéíóúñ][^]*?)(?=\s\d{1,2}\s*\.?\s*[-–]+[\s\-–/.]*[A-Za-zÁÉÍÓÚÑáéíóúñ]|$)/g;
    for (const line of region) {
      for (const seg of line.matchAll(SEG)) {
        const desc = fold(seg[2]);
        const known = RESPONSIBILITY_TEXT.find(([re]) => re.test(desc));
        if (known) codes.add(known[1]);
        else if (Number(seg[1]) >= 1 && Number(seg[1]) <= 60) codes.add(seg[1].padStart(2, '0'));
      }
    }
  }
  if (!codes.size) {
    const respIdx = find(/^53\. CODIGO/);
    if (respIdx >= 0) {
      const d = spacedDigits(F[respIdx].replace(/^53\. CODIGO/, '')).replace(/\D/g, '');
      for (let i = 0; i + 1 < d.length; i += 2) codes.add(d.slice(i, i + 2));
    }
  }
  r.responsabilidades = [...codes].sort();
  return r;
}

/**
 * Convierte lo leído del RUT a los campos del formulario de proveedor.
 * Separado de la lectura del texto para poder probarlo.
 */
function mapRutToSupplier(rut) {
  const warnings = [];
  const nit = digits(rut.nit) || digits(rut.numero_identificacion);
  const dv = digits(rut.dv);
  const isNatural = rut.tipo_contribuyente === 'persona_natural';
  if (rut.dv_calculado) {
    warnings.push(`El dígito de verificación no se leyó con claridad: se calculó (${dv}) para el NIT ${nit}. Confirme el NIT con el RUT.`);
  } else if (nit && dv && String(computeNitCheckDigit(nit)) !== dv) {
    warnings.push(`El dígito de verificación leído (${dv}) no corresponde al NIT ${nit} (debería ser ${computeNitCheckDigit(nit)}). Revise el NIT.`);
  }
  let personName = [rut.primer_nombre, rut.otros_nombres, rut.primer_apellido, rut.segundo_apellido].map(clean).filter(Boolean).join(' ');
  if (!personName && rut.nombre_completo) {
    const ordered = orderPersonName(rut.nombre_completo);
    personName = ordered.name;
    if (!ordered.sure) warnings.push(`Revise el orden del nombre: el RUT trae "${clean(rut.nombre_completo)}" (apellidos y nombres en un solo renglón).`);
  }
  const name = clean(rut.razon_social) || personName;
  if (!name) warnings.push('No se leyó la razón social ni el nombre.');

  const resp = [...new Set((rut.responsabilidades || []).map((r) => digits(r).padStart(2, '0')).filter(Boolean))].sort();
  let taxRegime = '';
  if (resp.includes('47')) taxRegime = 'simple';
  else if (resp.includes('48')) taxRegime = 'comun';
  else if (resp.includes('49')) taxRegime = 'no_responsable';
  const fiscal = [];
  for (const [code, ubl] of [['13', 'O-13'], ['15', 'O-15'], ['23', 'O-23'], ['47', 'O-47']]) if (resp.includes(code)) fiscal.push(ubl);
  if (!fiscal.length) fiscal.push('R-99-PN');

  const dept = digits(rut.departamento_codigo);
  const mun = digits(rut.municipio_codigo);
  const cityCode = dept.length === 2 && mun.length === 3 ? dept + mun : '';
  const pais = clean(rut.pais).toUpperCase();
  const isColombia = !pais || pais.includes('COLOMBIA');

  let obligatedToInvoice = null;
  if (['48', '47', '52'].some((c) => resp.includes(c))) obligatedToInvoice = true;
  else if (isNatural && resp.includes('49')) obligatedToInvoice = false;

  const phones = [digits(rut.telefono_1), digits(rut.telefono_2)].filter(Boolean);
  const mobile = phones.find((p) => p.length === 10 && p.startsWith('3')) || '';
  const phone = phones.find((p) => p !== mobile) || '';

  return {
    supplier: {
      name,
      business_name: clean(rut.razon_social) || '',
      trade_name: clean(rut.nombre_comercial) || '',
      tax_id: nit,
      document_type: '31',
      person_type: isNatural ? 'natural' : (rut.tipo_contribuyente === 'persona_juridica' || clean(rut.razon_social) ? 'juridica' : ''),
      tax_regime: taxRegime,
      fiscal_responsibilities: fiscal,
      address: clean(rut.direccion),
      city: titleCase(rut.municipio),
      state: titleCase(rut.departamento),
      city_code: isColombia ? cityCode : '',
      country_code: isColombia ? 'CO' : '',
      postal_code: digits(rut.codigo_postal),
      email: clean(rut.correo).toLowerCase(),
      phone,
      mobile,
      retention_config: {
        is_gran_contribuyente: resp.includes('13'),
        is_autoretenedor: resp.includes('15'),
        ...(isNatural ? { is_declarante: resp.includes('05') } : {}),
      },
      // Obligado a facturar: responsable de IVA (48), SIMPLE (47) o facturador
      // electrónico (52). Persona natural no responsable de IVA (49) sin la 52:
      // no factura, las compras a él van con documento soporte. Si no, no se
      // toca (un RUT de inscripción puede no traer la 52 todavía).
      ...(obligatedToInvoice === null ? {} : { is_obligated_to_invoice: obligatedToInvoice }),
    },
    rut: {
      nit, dv, ciiu: digits(rut.actividad_principal_ciiu), responsibilities: resp,
      profile: profileLabels(resp),
      observations: clean(rut.observaciones) || null,
    },
    warnings: obligatedToInvoice === false ? [...warnings, NOT_INVOICING_WARNING] : warnings,
  };
}

// Perfil tributario que se muestra al usuario después de leer el RUT (lo que
// se marcó en el formulario), en el orden en que importa para retenciones.
const PROFILE_LABELS = [
  ['47', 'Régimen Simple (SIMPLE)'],
  ['48', 'Responsable de IVA'],
  ['49', 'No responsable de IVA'],
  ['13', 'Gran contribuyente'],
  ['15', 'Autorretenedor de renta'],
  ['07', 'Agente de retención en la fuente (renta)'],
  ['09', 'Agente de retención de IVA'],
  ['23', 'Agente de retención de IVA'],
  ['05', 'Declarante de renta (régimen ordinario)'],
  ['04', 'Régimen tributario especial'],
  ['33', 'Responsable de impuesto al consumo (INC)'],
  ['52', 'Facturador electrónico'],
  ['42', 'Obligado a llevar contabilidad'],
];
const NOT_INVOICING_WARNING = 'Persona natural no responsable de IVA y sin la responsabilidad 52 (facturador electrónico): se marcó "no obligado a facturar", así que las compras a este proveedor van con documento soporte. Verifíquelo.';

function profileLabels(resp) {
  return [...new Set(PROFILE_LABELS.filter(([code]) => resp.includes(code)).map(([, label]) => label))];
}

/**
 * Lo leído del RUT llevado a los campos del formulario de cliente
 * (CustomerFormModal): empresa o persona, documento, nombre, contacto,
 * ubicación y si el cliente le practica retenciones al negocio:
 * 07 (retención en la fuente), 09 (retención en IVA), 13 (gran contribuyente)
 * o 23 (agente de retención en IVA) → sí; solo Régimen Simple (47) → no; si no, automático.
 */
function mapRutToCustomer(rut) {
  const base = mapRutToSupplier(rut);
  const s = base.supplier;
  const resp = base.rut.responsibilities;
  const isCompany = s.person_type === 'juridica';
  const docType = isCompany ? '31' : (digits(rut.tipo_documento) || '13');
  const taxId = isCompany ? s.tax_id : (digits(rut.numero_identificacion) || s.tax_id);
  // Agente de retención (07 renta, 09/23 IVA, 13 gran contribuyente). ReteIVA
  // solo la practican los agentes de ReteIVA (13, 09, 23): si no lo es, la
  // tarifa de ReteIVA del cliente queda en 0 (si no, se usaría la general).
  let retention = {};
  if (resp.some((c) => ['07', '09', '13', '23'].includes(c))) {
    retention = { withholding_agent: true, is_exento: false };
    if (!resp.some((c) => ['09', '13', '23'].includes(c))) retention.reteiva_rate = 0;
  } else if (resp.includes('47')) retention = { withholding_agent: false, is_exento: false };
  return {
    customer: {
      customer_type: isCompany ? 'company' : 'individual',
      document_type: docType,
      tax_id: taxId,
      full_name: s.name,
      business_name: isCompany ? s.business_name : '',
      email: s.email,
      phone: s.phone,
      mobile: s.mobile,
      address: s.address,
      city: s.city,
      state: s.state,
      city_code: s.city_code,
      retention_config: retention,
    },
    rut: base.rut,
    warnings: base.warnings.filter((w) => w !== NOT_INVOICING_WARNING),
  };
}

/**
 * Lo leído del RUT de la propia empresa llevado a su perfil tributario
 * (Ajustes → Impuestos, tenant.tax_config):
 *   fiscal_profile.regime            47 → 'simple'; si no, 'ordinario'
 *   fiscal_profile.is_iva_responsible 48 → sí; 49 → no
 *   fiscal_profile.is_gran_contribuyente 13
 *   fiscal_profile.is_agente_reteiva 13, 09 o 23 (practica ReteIVA en compras)
 *   is_autoretenedor (ventas)        15: los clientes no le practican ReteFuente
 *   taxes_enabled                    impuestos que cobra: IVA ('01') con 48 sí / 49 no;
 *                                    INC ('04') con 33
 * Solo trae los campos que el RUT permite saber (sin responsabilidades leídas
 * no cambia nada). `tax_id` sirve para avisar si el RUT no es de la empresa.
 */
function mapRutToTenantProfile(rut, { tax_id: companyTaxId } = {}) {
  const base = mapRutToSupplier(rut);
  const resp = base.rut.responsibilities;
  const warnings = base.warnings.filter((w) => w !== NOT_INVOICING_WARNING);
  const fiscal_profile = {};
  const taxes_enabled = {};
  let is_autoretenedor;
  if (resp.length) {
    fiscal_profile.regime = resp.includes('47') ? 'simple' : 'ordinario';
    if (resp.includes('48')) fiscal_profile.is_iva_responsible = true;
    else if (resp.includes('49')) fiscal_profile.is_iva_responsible = false;
    fiscal_profile.is_gran_contribuyente = resp.includes('13');
    fiscal_profile.is_agente_reteiva = resp.some((c) => ['09', '13', '23'].includes(c));
    is_autoretenedor = resp.includes('15');
    if (resp.includes('48')) taxes_enabled['01'] = true;
    else if (resp.includes('49')) taxes_enabled['01'] = false;
    if (resp.includes('33')) taxes_enabled['04'] = true;
  } else {
    warnings.push('No se leyeron las responsabilidades (casilla 53): el perfil tributario no se cambió.');
  }
  const ours = digits(companyTaxId).slice(0, 9);
  if (ours && base.supplier.tax_id && !base.supplier.tax_id.startsWith(ours) && !ours.startsWith(base.supplier.tax_id)) {
    warnings.unshift(`El RUT es del NIT ${base.supplier.tax_id} y la empresa tiene el NIT ${companyTaxId}: ¿es el RUT correcto?`);
  }
  return {
    tax_profile: { fiscal_profile, taxes_enabled, ...(is_autoretenedor === undefined ? {} : { is_autoretenedor }) },
    company: { name: base.supplier.name, tax_id: base.supplier.tax_id, dv: base.rut.dv },
    rut: base.rut,
    warnings,
  };
}

/**
 * Lee el RUT con el servicio OCR propio. Devuelve { supplier, rut, warnings }.
 * Errores con statusCode 400 (archivo) / 422 (no es un RUT o no se leyó) /
 * 502-503 (servicio OCR no disponible).
 */
async function readRut(buffer, mimetype, filename = 'rut', target = 'supplier', options = {}) {
  if (!ACCEPTED.includes(mimetype)) throw Object.assign(new Error('Suba el RUT en PDF o como imagen (JPG, PNG o WEBP).'), { statusCode: 400 });
  const { extractText } = require('../ocr/ocrClient');
  let text;
  try {
    ({ text } = await extractText({ buffer, filename, mimeType: mimetype, documentId: 'rut', maxPages: 1 }));
  } catch (error) {
    // ocrClient habla de "factura": aquí el mensaje es del RUT.
    const messages = {
      503: 'La lectura del RUT no está disponible en este momento: ingrese los datos a mano.',
      502: 'No se pudo leer el RUT (el servicio de lectura no respondió). Ingrese los datos a mano.',
      413: 'El archivo es demasiado grande.',
      422: 'No se pudo leer el archivo. Pruebe con el PDF que descarga la DIAN o una foto más nítida.',
    };
    if (error.statusCode && messages[error.statusCode]) throw Object.assign(new Error(messages[error.statusCode]), { statusCode: error.statusCode });
    throw error;
  }
  if (!String(text || '').trim()) throw Object.assign(new Error('No se detectó texto. Use el PDF que descarga la DIAN o una foto más nítida.'), { statusCode: 422 });
  const rut = parseRutText(text);
  if (!rut.es_rut) throw Object.assign(new Error('El archivo no parece un RUT de la DIAN (formulario 001).'), { statusCode: 422 });
  let result;
  if (target === 'customer') result = mapRutToCustomer(rut);
  else if (target === 'tenant') result = mapRutToTenantProfile(rut, options);
  else result = mapRutToSupplier(rut);
  if (!(result.supplier || result.customer || result.company).tax_id) result.warnings.push('No se leyó el NIT.');
  if (rut.observaciones) result.warnings.push(rut.observaciones);
  return result;
}

module.exports = { readRut, parseRutText, mapRutToSupplier, mapRutToCustomer, mapRutToTenantProfile, orderPersonName, computeNitCheckDigit };
