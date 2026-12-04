// backend/src/services/dian/dianKitAdapter.js
/**
 * Adaptador dian-kit — envuelve el SDK @dian-kit/sdk-node
 * para integrarlo con la arquitectura existente de Pitbox.
 *
 * Maneja: inicialización del DOMParser, carga de certificados,
 * generación de XML UBL 2.1, firma XAdES-BES, y envío a DIAN.
 */
'use strict';

const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');
const { setNodeDependencies } = require('xadesjs');
const { DianKit } = require('@dian-kit/sdk-node');
const logger = require('../../config/logger');
const { escXml } = require('./dianXmlBuilder');
const { parseServiceUrls, callWithFailover } = require('../../utils/serviceUrls');
const { dianPaymentMeans } = require('../sales/paymentTerms.service');
const { isSimulation, simulationConfig, simulatedResponse } = require('./dianSimulation');
const { parseResponsibilities, formatResponsibilities, partyTaxScheme } = require('../../utils/fiscalResponsibilities');

// Inicializar dependencias de Node para xadesjs/xmldsigjs/xml-core
// IMPORTANTE: debe ejecutarse ANTES de cualquier uso de DianKit
let _initialized = false;
function initDeps() {
  if (_initialized) return;
  setNodeDependencies({ DOMParser, XMLSerializer });
  // xmldsigjs tiene su propia instancia de xml-core
  try {
    const path = require('path');
    // Resuelto desde xmldsigjs (no desde process.cwd()): en Windows el cwd
    // puede venir como "d:\" y los módulos como "D:\", y Node los toma por
    // dos instancias distintas de xml-core (la firma fallaba con
    // "Node dependency not found: DOMParser" en pruebas locales).
    const xmldsigXmlCorePath = require.resolve('xml-core', {
      paths: [path.dirname(require.resolve('xmldsigjs/package.json'))],
    });
    require(xmldsigXmlCorePath).setNodeDependencies({ DOMParser, XMLSerializer });
  } catch (e) {
    logger.warn('[DIAN-Kit] No se pudo configurar xmldsigjs xml-core:', e.message);
  }
  _initialized = true;
}

// Caché de instancias DianKit por tenant
const _kitCache = new Map();

/**
 * Obtiene o crea una instancia de DianKit para un tenant.
 * Cachea la instancia para evitar recargar el certificado en cada llamada.
 */
function getKit(tenant) {
  // Simulación: datos y certificado de demostración para lo que falte (ver dianSimulation.js).
  const cfg = simulationConfig(tenant);
  // La clave incluye el entorno: los envíos de prueba fuerzan habilitación
  // (ver dianAutoTestService#forceTestEnvironment) aunque el tenant ya esté
  // en producción, y no deben reutilizar el kit de producción ni pisarlo.
  const envKey = cfg.environment === 'production' ? 'production' : (isSimulation(cfg) ? 'simulation' : 'test');
  const cacheKey = `${tenant.id}:${envKey}`;
  if (_kitCache.has(cacheKey)) return _kitCache.get(cacheKey);

  initDeps();

  if (!cfg.certificate_p12_base64 || cfg.certificate_p12_base64 === '[CONFIGURADO]') {
    throw new Error('Certificado digital no configurado para este tenant.');
  }
  if (!cfg.certificate_password) {
    throw new Error('Contraseña del certificado no configurada.');
  }

  const p12Buffer = Buffer.from(cfg.certificate_p12_base64, 'base64');
  const environment = cfg.environment === 'production' ? '1' : '2';

  const kit = new DianKit({
    certificate: p12Buffer,
    certificatePassword: cfg.certificate_password,
    environment,
    supplier: buildSelfParty(cfg, tenant),
    software: {
      id: cfg.software_id,
      pin: cfg.software_pin,
      providerNit: cleanId(cfg.software_provider_nit) || cleanId(cfg.nit),
      providerName: cfg.company_name || tenant.company_name,
    },
    numbering: {
      authorizationNumber: '18760000001', // Resolución estándar DIAN habilitación
      prefix: 'SETP',
      startNumber: 990000000,
      endNumber: 995000000,
      startDate: new Date(2019, 0, 19),
      endDate: new Date(2030, 0, 19),
      technicalKey: cfg.technical_key,
    },
    timeoutMs: 60000,
  });
  // Para patchSelfPartyTax() en createDocumentWithItemCodes(), que solo recibe el kit.
  kit.pitboxSelfTax = selfTaxInfo(cfg);

  _kitCache.set(cacheKey, kit);
  return kit;
}

/** Responsabilidades (lista con ';') y tributo del emisor, según la configuración DIAN. */
function selfTaxInfo(cfg) {
  return { taxLevelCode: formatResponsibilities(cfg.tax_level_code), taxScheme: partyTaxScheme(cfg) };
}

/**
 * Escribe en el PartyTaxScheme de TU empresa (AccountingSupplierParty en
 * factura y notas; AccountingCustomerParty en documento soporte) la lista
 * completa de responsabilidades ("O-15;O-47", Anexo 1.9: "separando cada uno
 * de los valores de la lista con ;") y el tributo de la tabla 13.2.6.2 (01
 * IVA, 04 INC, ZA IVA e INC, ZZ No aplica). @dian-kit solo emite un código y
 * el tributo 01. No toca el CUFE/CUDE (no los incluye) y va antes de firmar.
 */
function patchSelfPartyTax(xml, info, partyTag = 'AccountingSupplierParty') {
  if (!info) return xml;
  const re = new RegExp(`(<cac:${partyTag}>[\\s\\S]*?</cac:${partyTag}>)`);
  return xml.replace(re, (block) => block.replace(
    /(<cac:PartyTaxScheme>[\s\S]*?<\/cac:PartyTaxScheme>)/,
    (pts) => pts
      .replace(/(<cbc:TaxLevelCode[^>]*>)[^<]*(<\/cbc:TaxLevelCode>)/, `$1${escXml(info.taxLevelCode)}$2`)
      .replace(
        /<cac:TaxScheme>\s*<cbc:ID>[^<]*<\/cbc:ID>\s*<cbc:Name>[^<]*<\/cbc:Name>\s*<\/cac:TaxScheme>/,
        `<cac:TaxScheme><cbc:ID>${info.taxScheme.code}</cbc:ID><cbc:Name>${escXml(info.taxScheme.name)}</cbc:Name></cac:TaxScheme>`
      )
  ));
}

/**
 * Limpia espacios en blanco de números de identificación (NIT/cédula/DV).
 * Un espacio de más (ej. "222222222222 " capturado de un formulario) viaja
 * intacto al cálculo del CUFE, pero la DIAN normaliza espacios al parsear el
 * XML — el hash que ellos recalculan ya no coincide con el que enviamos, y
 * el documento se rechaza por "CUFE no calculado correctamente" (FAD06).
 */
function cleanId(value) {
  return value == null ? value : String(value).trim();
}

/**
 * Party (Party/PartyTaxInfo) de tu propia empresa, tal como la exige @dian-kit
 * para `DianKitConfig.supplier` — reutilizado también como `customer` al
 * generar un Documento Soporte, donde tú eres el adquirente, no el vendedor.
 */
function buildSelfParty(cfg, tenant) {
  // Responsabilidades del RUT (tabla 13.2.6.1). @dian-kit solo acepta UN
  // código en taxLevelCode: va el primero y patchSelfPartyTax() escribe la
  // lista completa ("O-15;O-47") y el tributo real antes de firmar. Antes,
  // sin configurar, salía O-13 (Gran contribuyente).
  const responsibilities = parseResponsibilities(cfg.tax_level_code);
  const isNatural = cfg.person_type === '2';
  const name = cfg.company_name || tenant.company_name;
  return {
    name,
    identification: {
      number: cleanId(cfg.nit),
      type: '31',
      dv: cleanId(cfg.dv) || '0',
    },
    // Tabla 13.2.3: 1 persona jurídica, 2 persona natural (antes fijo en 1).
    personType: isNatural ? '2' : '1',
    ...(isNatural && { person: splitPersonName(name) }),
    fiscalResponsibilities: responsibilities,
    taxInfo: {
      registrationName: name,
      companyId: { number: cleanId(cfg.nit), type: '31', dv: cleanId(cfg.dv) || '0' },
      taxLevelCode: responsibilities[0],
      taxScheme: { code: '01' },
      address: buildAddress(cfg, tenant),
    },
    address: buildAddress(cfg, tenant),
    email: cfg.email || tenant.email || 'facturacion@empresa.com',
  };
}

/**
 * Dígito de verificación de un NIT colombiano (algoritmo módulo 11 oficial
 * DIAN).
 */
function computeNitCheckDigit(nit) {
  const weights = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  const digits = String(nit).replace(/\D/g, '').split('').reverse();
  const sum = digits.reduce((acc, d, i) => acc + Number(d) * weights[i], 0);
  const mod = sum % 11;
  return mod < 2 ? mod : 11 - mod;
}

function buildAddress(cfg, tenant) {
  return {
    street: cfg.address || tenant.address || 'Sin direccion',
    cityCode: cfg.city_code || '11001',
    cityName: cfg.city || 'Bogota',
    departmentCode: cfg.city_code?.substring(0, 2) || '11',
    departmentName: cfg.dept || 'Cundinamarca',
    countryCode: 'CO',
    countryName: 'Colombia',
  };
}

/**
 * Parsea fecha YYYY-MM-DD a Date en mediodía UTC para evitar desfase por zona horaria.
 * Colombia es UTC-5, así que mediodía UTC = 7am Colombia (mismo día).
 */
function parseDateCol(dateStr) {
  if (!dateStr) return new Date();
  if (dateStr instanceof Date) return dateStr;
  const parts = String(dateStr).split('T')[0].split('-');
  if (parts.length === 3) {
    return new Date(Date.UTC(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]), 12, 0, 0));
  }
  return new Date(dateStr);
}

/**
 * Mapea códigos de régimen/taxLevel a fiscal responsibilities válidos para dian-kit.
 * Valores válidos: O-13, O-15, O-23, O-47, R-99-PN
 */
function mapFiscalResponsibility(code) {
  const valid = ['O-13', 'O-15', 'O-23', 'O-47', 'R-99-PN'];
  if (valid.includes(code)) return code;
  // Mapear códigos de régimen comunes
  const map = {
    '48': 'O-13',   // Responsable de IVA
    '49': 'R-99-PN', // No responsable
    'O-99': 'R-99-PN',
  };
  return map[code] || 'R-99-PN';
}

/**
 * Invalida la caché del kit para un tenant (cuando cambia la config).
 */
function invalidateKit(tenantId) {
  _kitCache.delete(`${tenantId}:production`);
  _kitCache.delete(`${tenantId}:test`);
}

/**
 * Mapea los items de venta al formato dian-kit.
 */
function mapLines(items) {
  return items.map((item, idx) => ({
    // Consecutivo de línea (1, 2, 3...). Antes iba el UUID del SaleItem y la
    // representación gráfica de la DIAN lo mostraba en la columna "Nro.".
    id: String(idx + 1),
    quantity: Number(item.quantity || 1),
    unitCode: item.unit_code || 'EA',
    description: item.description || item.name || item.product_name || 'Item',
    price: Number(item.unit_price || item.price || 0),
    lineExtensionAmount: Number(item.subtotal || item.lineExtensionAmount || 0),
    taxTotals: buildTaxTotalsForLine(item),
  }));
}

function buildTaxTotalsForLine(item) {
  const taxableAmount = Number(item.subtotal || item.lineExtensionAmount || 0);
  const totals = [];

  // IVA (01). Un ítem EXCLUIDO no causa IVA: no lleva TaxTotal de IVA (un
  // exento sí, con tarifa 0 %). Antes todo lo de 0 % se informaba como exento.
  if (item.iva_status !== 'excluido') {
    const ivaAmount = Number(item.tax_amount || 0);
    const ivaRate = Number(item.tax_rate || item.tax_percentage || 0);
    totals.push({
      taxAmount: ivaAmount,
      subtotals: [{ taxableAmount, taxAmount: ivaAmount, percent: ivaRate, taxScheme: { code: '01' } }],
    });
  }

  // INC (04) — impoconsumo
  const incAmount = Number(item.inc_amount || 0);
  const incRate = Number(item.inc_rate || 0);
  if (incAmount > 0) {
    totals.push({
      taxAmount: incAmount,
      subtotals: [{ taxableAmount, taxAmount: incAmount, percent: incRate, taxScheme: { code: '04' } }],
    });
  }

  // ICA (03)
  const icaAmount = Number(item.ica_amount || 0);
  const icaRate = Number(item.ica_rate || 0);
  if (icaAmount > 0) {
    totals.push({
      taxAmount: icaAmount,
      subtotals: [{ taxableAmount, taxAmount: icaAmount, percent: icaRate, taxScheme: { code: '03' } }],
    });
  }

  // Línea sin ningún impuesto (excluida de IVA y sin INC/ICA): no lleva
  // TaxTotal, pero el schema de @dian-kit exige al menos uno por línea
  // ("lines.N.taxTotals: expected array to have >=1 items"). Se pasa uno de
  // relleno marcado y stripTaxPlaceholders() lo quita del XML antes de firmar.
  if (totals.length === 0) {
    totals.push({
      taxAmount: 0,
      subtotals: [{ taxableAmount: 0, taxAmount: 0, percent: 0, taxScheme: { code: '01', name: NO_TAX_MARK } }],
    });
  }

  return totals;
}

const NO_TAX_MARK = 'PITBOX-SIN-IMPUESTO';

/** Quita del XML los TaxTotal de relleno de buildTaxTotalsForLine(). */
function stripTaxPlaceholders(xml) {
  if (!xml.includes(NO_TAX_MARK)) return xml;
  return xml.replace(
    new RegExp(`\\s*<cac:TaxTotal>(?:(?!<cac:TaxTotal>)[\\s\\S])*?${NO_TAX_MARK}[\\s\\S]*?<\\/cac:TaxTotal>`, 'g'),
    ''
  );
}

/**
 * Construye los taxTotals a nivel documento.
 */
function buildDocumentTaxTotals(items) {
  const ivaGroups = {};
  const incGroups = {}; // por tarifa: 4 %, 8 %, 16 %... (un TaxSubtotal por tarifa)
  let totalIca = 0, totalIcaBase = 0;

  for (const item of items) {
    const base = Number(item.subtotal || item.lineExtensionAmount || 0);

    // IVA (los excluidos no hacen parte de ningún grupo de IVA)
    if (item.iva_status !== 'excluido') {
      const ivaPct = Number(item.tax_rate || item.tax_percentage || 0);
      const ivaKey = `01_${ivaPct}`;
      if (!ivaGroups[ivaKey]) ivaGroups[ivaKey] = { pct: ivaPct, taxableAmount: 0, taxAmount: 0 };
      ivaGroups[ivaKey].taxableAmount += base;
      ivaGroups[ivaKey].taxAmount += Number(item.tax_amount || 0);
    }

    // INC
    if (Number(item.inc_amount || 0) > 0) {
      const incPct = Number(item.inc_rate || 0);
      if (!incGroups[incPct]) incGroups[incPct] = { pct: incPct, taxableAmount: 0, taxAmount: 0 };
      incGroups[incPct].taxableAmount += base;
      incGroups[incPct].taxAmount += Number(item.inc_amount);
    }

    // ICA
    if (Number(item.ica_amount || 0) > 0) {
      totalIca += Number(item.ica_amount);
      totalIcaBase += base;
    }
  }

  const result = Object.values(ivaGroups).map(g => ({
    taxAmount: g.taxAmount,
    subtotals: [{ taxableAmount: g.taxableAmount, taxAmount: g.taxAmount, percent: g.pct, taxScheme: { code: '01' } }],
  }));

  // INC (04): un solo tributo con un subtotal por tarifa. Antes iba un único
  // subtotal con el porcentaje promedio (8 % + 4 % mezclados daban un 6,x %
  // que no es tarifa válida para la DIAN).
  const incList = Object.values(incGroups);
  if (incList.length) {
    result.push({
      taxAmount: incList.reduce((s, g) => s + g.taxAmount, 0),
      subtotals: incList.map(g => ({ taxableAmount: g.taxableAmount, taxAmount: g.taxAmount, percent: g.pct, taxScheme: { code: '04' } })),
    });
  }

  // ICA (03)
  if (totalIca > 0) {
    result.push({
      taxAmount: totalIca,
      subtotals: [{ taxableAmount: totalIcaBase, taxAmount: totalIca, percent: totalIca / totalIcaBase * 1000, taxScheme: { code: '03' } }],
    });
  }

  return result;
}

/**
 * Party de una contraparte externa (comprador de una factura, o vendedor de
 * un Documento Soporte) a partir de un `customer`/`seller` explícito (ej.
 * comprador sintético de dianAutoTestService), o de los campos customer_*
 * denormalizados en `sale` al momento de facturar (Customer.city_code/
 * document_type copiados en sales.controller.js), o "Consumidor Final"/
 * Bogotá como último recurso.
 */
// Divide un nombre completo en FirstName/FamilyName para el grupo cac:Person
// que la DIAN exige para personas naturales (confirmado contra el ejemplo
// oficial "Ejemplificacion Muestras Gratis.xml" de la Caja de Herramientas
// FE: <cac:Person><cbc:FirstName>...</cbc:FirstName></cac:Person>, además
// del <cbc:AdditionalAccountID>2</cbc:AdditionalAccountID> -- ver más abajo).
// Heurística simple (sin captura de nombre/apellido por separado en el
// modelo actual de Supplier/Customer): la última palabra es el apellido, el
// resto el nombre. Si no hay más de una palabra, se repite -- @dian-kit
// exige ambos campos no vacíos.
function splitPersonName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: 'N/A', familyName: 'N/A' };
  if (parts.length === 1) return { firstName: parts[0], familyName: parts[0] };
  return { firstName: parts.slice(0, -1).join(' '), familyName: parts[parts.length - 1] };
}

function buildCounterpartyData(counterparty, sale) {
  if (isNonResidentSeller(counterparty)) return buildNonResidentSellerData(counterparty);
  const cityCode = counterparty?.cityCode || sale?.customer_city_code || '11001';
  const address = {
    street: counterparty?.address || sale?.customer_address || 'Sin direccion',
    cityCode,
    cityName: counterparty?.city || sale?.customer_city_name || 'Bogota',
    departmentCode: cityCode.substring(0, 2),
    departmentName: counterparty?.dept || sale?.customer_department_name || 'Cundinamarca',
    countryCode: 'CO',
    countryName: 'Colombia',
    // La regla DSAJ08a exige, entre otros, el elemento PostalZone dentro de
    // cac:PhysicalLocation/cac:Address del vendedor de un Documento Soporte
    // -- @dian-kit solo lo emite si `address.postalZone` viene informado
    // (antes nunca se pasaba, así que el grupo quedaba incompleto). No hay
    // tabla de códigos postales reales en el sistema (Supplier/Customer no
    // capturan ese dato) -- MEJOR ESFUERZO: se deriva del código DIVIPOLA de
    // 5 dígitos con un dígito de relleno para cumplir la estructura de 6
    // dígitos que exige el código postal colombiano (la regla solo valida
    // "estructura", no que corresponda a una tabla real de códigos postales).
    postalZone: counterparty?.postalZone || sale?.customer_postal_code || `${cityCode}0`,
  };
  const schemeID = counterparty?.schemeID || sale?.customer_document_type || '31';
  const name = counterparty?.name || sale?.customer_name || 'Consumidor Final';
  // DocumentType.NIT ("31") es el único tipo de identificación exclusivo de
  // persona jurídica en la tabla 13.2.1 de la DIAN -- cualquier otro (13
  // cédula, 22 cédula extranjería, 41 pasaporte, etc.) es persona natural.
  // AdditionalAccountID (tabla 13.2.3) y el grupo cac:Person dependen de
  // esto -- antes quedaba fijo en personType '1' (jurídica) sin importar el
  // tipo real, lo que la DIAN rechaza para un vendedor persona natural
  // (reglas DSAJ08a/DSFC03: "conjunto de elementos" y "código" incorrectos
  // según la procedencia del vendedor).
  const isNatural = schemeID !== '31';
  const personType = isNatural ? '2' : '1';
  const counterpartyNumber = cleanId(counterparty?.nit || sale?.customer_tax_id) || '13832081';
  // El DV solo aplica a NIT (schemeID 31) -- Customer/Supplier no tienen
  // columna `dv` en el modelo, así que casi nunca viene explícito. Antes se
  // caía a '0' fijo, lo que la DIAN rechaza con FAK24 ("DV no corresponde al
  // NIT informado") salvo que el DV real fuera 0 por casualidad. Se calcula
  // con el mismo algoritmo módulo 11 que ya se usa para el vendedor de
  // Documento Soporte (ver computeNitCheckDigit más arriba).
  const counterpartyDv = cleanId(counterparty?.dv) || (schemeID === '31' ? String(computeNitCheckDigit(counterpartyNumber)) : '0');

  return {
    name,
    identification: {
      number: counterpartyNumber,
      type: schemeID,
      dv: counterpartyDv,
    },
    personType,
    ...(isNatural && { person: splitPersonName(name) }),
    fiscalResponsibilities: [mapFiscalResponsibility(counterparty?.regimeCode || counterparty?.taxLevelCode || 'R-99-PN')],
    taxInfo: {
      registrationName: name,
      companyId: {
        number: counterpartyNumber,
        type: schemeID,
        dv: counterpartyDv,
      },
      taxLevelCode: counterparty?.taxLevelCode || 'R-99-PN',
      taxScheme: { code: '01' },
      address,
    },
    address,
    // Sin valor por defecto: el schema de @dian-kit exige un email con
    // formato válido CUANDO el campo viene presente, pero lo acepta ausente
    // (`.email().optional()`) — un '' por defecto rompía la validación para
    // cualquier cliente/proveedor sin correo registrado.
    ...((counterparty?.email || sale?.customer_email) && { email: counterparty?.email || sale?.customer_email }),
  };
}

// ── Vendedor no residente (Documento Soporte, CustomizationID 11) ─────────
// Proveedor del exterior (p. ej. un SaaS de EE. UU.): el Anexo Técnico pide
// solo CityName (texto libre), AddressLine y Country (alfa-2 de la tabla
// 16.4.1) en la dirección (DSAJ08b), CompanyID con su tipo real (DSAJ25b: 50,
// 42...) y sin DV (DSAJ24 solo aplica a residentes). @dian-kit exige todos los
// campos de dirección y no conoce la operación 11, así que se arma con
// marcadores y se corrige el XML en applyNonResidentSeller().
function isNonResidentSeller(seller) {
  return Boolean(seller?.countryCode) && String(seller.countryCode).toUpperCase() !== 'CO';
}

function buildNonResidentSellerData(seller) {
  const { countryByCode } = require('../../data/countries-dian');
  const countryCode = String(seller.countryCode).toUpperCase();
  const address = {
    street: seller.address || 'Sin direccion',
    cityCode: '00000', // marcador: se quita del XML
    cityName: seller.city,
    departmentCode: '00', // marcador: se quita del XML
    departmentName: '-', // marcador: se quita del XML
    countryCode,
    countryName: countryByCode(countryCode)?.name || seller.countryName || countryCode,
  };
  const schemeID = seller.schemeID || '50';
  const number = cleanId(seller.nit);
  const isNatural = seller.personType === 'natural';
  return {
    name: seller.name,
    identification: { number, type: schemeID },
    personType: isNatural ? '2' : '1',
    ...(isNatural && { person: splitPersonName(seller.name) }),
    fiscalResponsibilities: [mapFiscalResponsibility('R-99-PN')],
    taxInfo: {
      registrationName: seller.name,
      companyId: { number, type: schemeID },
      taxLevelCode: 'R-99-PN',
      taxScheme: { code: '01' },
      address,
    },
    address,
    ...(seller.email && { email: seller.email }),
  };
}

/** Corrige el XML (ya simplificado) para un vendedor no residente. */
function applyNonResidentSeller(xml, seller) {
  const block = xml.match(/<cac:AccountingSupplierParty>[\s\S]*?<\/cac:AccountingSupplierParty>/);
  if (!block) return xml;
  const schemeID = seller.schemeID || '50';
  const fixed = block[0]
    // Sin código de municipio, código postal ni departamento (DSAJ08b).
    .replace(/<cbc:ID>[^<]*<\/cbc:ID>(\s*<cbc:CityName>)/, '$1')
    .replace(/<cbc:PostalZone>[^<]*<\/cbc:PostalZone>/, '')
    .replace(/<cbc:CountrySubentity>[^<]*<\/cbc:CountrySubentity>/, '')
    .replace(/<cbc:CountrySubentityCode>[^<]*<\/cbc:CountrySubentityCode>/, '')
    // Tipo de identificación real y sin DV (simplifySupplierParty fuerza "31").
    .replace(/<cbc:CompanyID([^>]*)>/, (m, attrs) => `<cbc:CompanyID${attrs.replace(/\s*schemeID="[^"]*"/, '').replace(/schemeName="[^"]*"/, `schemeName="${schemeID}"`)}>`);
  return xml
    .replace(block[0], fixed)
    .replace(/<cbc:CustomizationID>10<\/cbc:CustomizationID>/, '<cbc:CustomizationID>11</cbc:CustomizationID>');
}

/**
 * Reduce el <cac:AccountingSupplierParty> (vendedor) generado por
 * @dian-kit -- pensado para un Party de factura estándar (PartyIdentification
 * + PartyName + PartyTaxScheme + PartyLegalEntity + Contact/Person) -- a la
 * estructura MÍNIMA que exige la DIAN para el vendedor de un Documento
 * Soporte: solo AdditionalAccountID, PhysicalLocation y PartyTaxScheme
 * (RegistrationName/CompanyID/TaxLevelCode/TaxScheme). Confirmado contra los
 * ejemplos oficiales "DocumentoSoporte-OperacionConResidente.xml" y
 * "NotaDeAjuste.xml" de la Caja de Herramientas Documento Soporte -- ningún
 * PartyIdentification/PartyName/PartyLegalEntity/Contact/Person aparece ahí
 * (regla DSAJ08a: "no fue informado el conjunto de elementos correctos de
 * acuerdo a la procedencia del vendedor" -- @dian-kit informa DE MÁS, no de
 * menos). El TaxScheme también se fuerza a ZZ/"No aplica" -- el vendedor no
 * obligado a facturar no tiene por qué estar registrado bajo el régimen de
 * IVA (01) que sí usamos para el propio OFE.
 */
function simplifySupplierParty(xml) {
  const block = xml.match(/<cac:AccountingSupplierParty>[\s\S]*?<\/cac:AccountingSupplierParty>/);
  if (!block) return xml;
  const src = block[0];
  const additionalAccountId = (src.match(/<cbc:AdditionalAccountID>([^<]*)<\/cbc:AdditionalAccountID>/) || [])[1] || '1';
  const physicalLocation = (src.match(/<cac:PhysicalLocation>[\s\S]*?<\/cac:PhysicalLocation>/) || [])[0] || '';
  const registrationName = (src.match(/<cbc:RegistrationName>([^<]*)<\/cbc:RegistrationName>/) || [])[0] || '';
  // La regla DSAJ25a exige que @schemeName sea SIEMPRE literal "31" en este
  // campo específico para Documento Soporte, sin importar el tipo de
  // documento real del vendedor (persona natural incluida) -- confirmado
  // contra el ejemplo oficial "DocumentoSoporte-OperacionConResidente.xml",
  // que lo deja fijo en "31". @dian-kit arma schemeName con el tipo real
  // (buildCounterpartyData -> party.identification.type, p.ej. "13" para
  // cédula) porque asume el Party genérico de factura -- se fuerza acá,
  // mismo patrón que ya se usa para <sts:ProviderID> más abajo.
  const companyIdMatch = (src.match(/<cbc:CompanyID[^>]*>[^<]*<\/cbc:CompanyID>/) || [])[0] || '';
  const companyId = companyIdMatch.replace(/schemeName="[^"]*"/, 'schemeName="31"');
  const taxLevelCode = (src.match(/<cbc:TaxLevelCode[^>]*>[^<]*<\/cbc:TaxLevelCode>/) || [])[0] || '';

  const rebuilt = `<cac:AccountingSupplierParty>` +
    `<cbc:AdditionalAccountID>${additionalAccountId}</cbc:AdditionalAccountID>` +
    `<cac:Party>${physicalLocation}` +
    `<cac:PartyTaxScheme>${registrationName}${companyId}${taxLevelCode}` +
    `<cac:TaxScheme><cbc:ID>ZZ</cbc:ID><cbc:Name>No aplica</cbc:Name></cac:TaxScheme>` +
    `</cac:PartyTaxScheme>` +
    `</cac:Party></cac:AccountingSupplierParty>`;

  return xml.replace(src, rebuilt);
}

/**
 * Quita <cac:RegistrationAddress> (dentro de PartyTaxScheme) y
 * <cac:PartyLegalEntity> del AccountingCustomerParty -- confirmado por un
 * caso real ajeno con el mismo rechazo (ZB01, Nota de Ajuste al Documento
 * Soporte, foro facturasyrespuestas.com/4721): esos dos nodos sobran ahí
 * para esta familia de documento, tanto en el vendedor (ya se quita en
 * simplifySupplierParty) como en el comprador/adquirente (customer, que acá
 * eres tú mismo -- ver buildSelfParty()). No se toca nada más del bloque.
 */
function simplifyCustomerParty(xml) {
  const block = xml.match(/<cac:AccountingCustomerParty>[\s\S]*?<\/cac:AccountingCustomerParty>/);
  if (!block) return xml;
  let src = block[0];
  src = src.replace(/<cac:RegistrationAddress>[\s\S]*?<\/cac:RegistrationAddress>/, '');
  src = src.replace(/<cac:PartyLegalEntity>[\s\S]*?<\/cac:PartyLegalEntity>/, '');
  return xml.replace(block[0], src);
}

function buildLegalMonetaryTotal(items) {
  const subtotal = items.reduce((s, it) => s + Number(it.subtotal || it.lineExtensionAmount || 0), 0);
  // TaxExclusiveAmount = base de las líneas que llevan algún impuesto: un
  // excluido sin INC no tiene TaxTotal y su valor no entra en la base gravada.
  const taxableBase = items
    .filter((it) => it.iva_status !== 'excluido' || Number(it.inc_amount || 0) > 0)
    .reduce((s, it) => s + Number(it.subtotal || it.lineExtensionAmount || 0), 0);
  // IVA + INC (el INC ya iba en los TaxTotal pero no en el total del documento).
  const taxAmount = items.reduce((s, it) => s + Number(it.tax_amount || 0) + Number(it.inc_amount || 0), 0);
  const total = subtotal + taxAmount;
  return {
    lineExtensionAmount: subtotal,
    taxExclusiveAmount: taxableBase,
    taxInclusiveAmount: total,
    allowanceTotalAmount: 0,
    chargeTotalAmount: 0,
    prepaidAmount: 0,
    payableAmount: total,
  };
}

/**
 * Descuento global de la venta (sale.global_discount_amount, ver
 * resolveGlobalDiscount en sales.controller.js): se resta DESPUÉS de
 * impuestos, así que NO cambia la base gravable -- en el Anexo Técnico es un
 * cac:AllowanceCharge a nivel de documento (ChargeIndicator=false) +
 * LegalMonetaryTotal/AllowanceTotalAmount, y PayableAmount = TaxInclusive -
 * descuento. Antes no se transmitía: la DIAN recibía el total sin descuento
 * y la factura no coincidía con lo cobrado.
 * @dian-kit solo arma AllowanceCharge por línea, así que el nodo del
 * documento se inyecta ANTES de firmar (mismo mecanismo que patchAiuXml).
 * El PayableAmount sí va en el input: de ahí sale el ValTot del CUFE.
 * PENDIENTE validar en habilitación: si la DIAN exige
 * AllowanceChargeReasonCode a nivel de documento.
 */
function applyGlobalDiscount(input, sale) {
  const discount = Math.round(Number(sale?.global_discount_amount || 0) * 100) / 100;
  if (!(discount > 0)) return null;
  const lmt = input.legalMonetaryTotal;
  const base = Math.round(lmt.taxInclusiveAmount * 100) / 100;
  if (discount > base) throw new Error(`El descuento global (${discount}) supera el total de la factura (${base}).`);
  lmt.allowanceTotalAmount = discount;
  lmt.payableAmount = Math.round((base - discount) * 100) / 100;
  const factor = base > 0 ? (discount / base) * 100 : 0;
  const amt = (n) => n.toFixed(2);
  const node = '<cac:AllowanceCharge>'
    + '<cbc:ID>1</cbc:ID>'
    + '<cbc:ChargeIndicator>false</cbc:ChargeIndicator>'
    + '<cbc:AllowanceChargeReason>Descuento global</cbc:AllowanceChargeReason>'
    + `<cbc:MultiplierFactorNumeric>${factor.toFixed(2)}</cbc:MultiplierFactorNumeric>`
    + `<cbc:Amount currencyID="COP">${amt(discount)}</cbc:Amount>`
    + `<cbc:BaseAmount currencyID="COP">${amt(base)}</cbc:BaseAmount>`
    + '</cac:AllowanceCharge>';
  // Orden UBL: ... PaymentMeans, AllowanceCharge, TaxTotal, LegalMonetaryTotal.
  return (xml) => {
    const taxIdx = xml.indexOf('<cac:TaxTotal');
    const totalIdx = xml.indexOf('<cac:LegalMonetaryTotal');
    const at = taxIdx >= 0 && taxIdx < totalIdx ? taxIdx : totalIdx;
    if (at < 0) throw new Error('No se encontró dónde insertar el descuento global en el XML.');
    return xml.slice(0, at) + node + xml.slice(at);
  };
}

/**
 * Crea y firma una factura usando dian-kit.
 * Retorna { xml, signedXml, cufe, documentNumber }.
 */
/**
 * Factura AIU (tipo de operación 09, Anexo Técnico tabla TipoOperacion):
 * @dian-kit solo admite 10/20/30 en su schema, así que el documento se arma
 * como estándar y, ANTES de firmar, se cambia CustomizationID a 09 y se pone
 * en la primera línea la nota "Contrato de servicios AIU por concepto de: …"
 * (como en el ejemplo oficial Servicios.xml de la Caja de Herramientas). El
 * CUFE no incluye CustomizationID, así que no cambia. Las líneas A/I/U las
 * agrega dianService (ver aiu.service.js#aiuDianLines), con IVA solo en la
 * Utilidad.
 *
 * MEJOR ESFUERZO: validar con un envío al set de habilitación antes de
 * facturar AIU en producción.
 */
function patchAiuXml(xml, aiu) {
  const note = `Contrato de servicios AIU por concepto de: ${aiu.object || ''}`.trim();
  return xml
    .replace(/<cbc:CustomizationID>[^<]*<\/cbc:CustomizationID>/, '<cbc:CustomizationID>09</cbc:CustomizationID>')
    .replace(
      /(<cac:InvoiceLine>\s*<cbc:ID>[^<]*<\/cbc:ID>)/,
      `$1<cbc:Note>${escXml(note)}</cbc:Note>`
    );
}

/**
 * Código del producto en cada línea. addLineNode() de @dian-kit solo emite
 * <cbc:Description> dentro de <cac:Item>, así que la columna "Código" de la
 * representación gráfica de la DIAN salía vacía. Se agrega el SKU como
 * SellersItemIdentification y StandardItemIdentification (esquema 999,
 * codificación propia del contribuyente). Las líneas del XML salen en el
 * mismo orden que `items` (ver mapLines). Líneas sin SKU (servicios sin
 * código, AIU, combos colapsados) quedan como estaban.
 */
function injectItemCodes(xml, items) {
  let idx = 0;
  return xml.replace(/(<cac:Item>\s*<cbc:Description>[^<]*<\/cbc:Description>)/g, (m) => {
    const item = items[idx++] || {};
    const code = String(item.product_sku || item.sku || '').trim();
    const unspsc = unspscOf(item);
    if (!code && !unspsc) return m;
    const sellers = code ? `<cac:SellersItemIdentification><cbc:ID>${escXml(code)}</cbc:ID></cac:SellersItemIdentification>` : '';
    // Tabla 13.3.5: UNSPSC = schemeID 001, schemeAgencyID 10 (Colombia
    // Compra Eficiente); sin UNSPSC, codificación propia 999 (sin agencia).
    // UBL admite un solo StandardItemIdentification por ítem.
    const standard = unspsc
      ? `<cac:StandardItemIdentification><cbc:ID schemeID="001" schemeAgencyID="10" schemeName="UNSPSC">${unspsc}</cbc:ID></cac:StandardItemIdentification>`
      : `<cac:StandardItemIdentification><cbc:ID schemeID="999" schemeName="Estándar de adopción del contribuyente">${escXml(code)}</cbc:ID></cac:StandardItemIdentification>`;
    return `${m}${sellers}${standard}`;
  });
}

function unspscOf(item) {
  const v = String(item.unspsc_code || item.product?.unspsc_code || '').trim();
  return /^\d{8}$/.test(v) ? v : null;
}

/**
 * Trae el código UNSPSC de cada producto (products.unspsc_code) a las líneas
 * que no lo traen. Las líneas son SaleItem/ítems de nota/objetos sueltos:
 * se lee product_id y se deja `unspsc_code` en la misma línea.
 */
async function attachUnspscCodes(items) {
  const ids = [...new Set(items
    .filter((it) => it && !unspscOf(it))
    .map((it) => it.product_id || it.product?.id)
    .filter(Boolean))];
  if (!ids.length) return items;
  try {
    const Product = require('../../models/inventory/Product');
    const rows = await Product.findAll({ where: { id: ids }, attributes: ['id', 'unspsc_code'], raw: true });
    const byId = new Map(rows.map((r) => [r.id, r.unspsc_code]));
    for (const it of items) {
      if (!it || unspscOf(it)) continue;
      const code = byId.get(it.product_id || it.product?.id);
      if (code) it.unspsc_code = code;
    }
  } catch (err) {
    // Sin el código la línea sale con la codificación propia (999): no se
    // frena la factura por esto.
    logger.warn(`[dianKit] No se pudieron leer los códigos UNSPSC: ${err.message}`);
  }
  return items;
}

/**
 * Factura / nota crédito / nota débito con los códigos de producto
 * inyectados. Mismo camino que kit.createInvoice/createCreditNote/
 * createDebitNote (assembleDocument + processDocument), con el builder
 * envuelto para parchear el XML antes de la firma. `extraPatch` permite
 * encadenar otro parche (AIU).
 */
async function createDocumentWithItemCodes(kit, kind, input, items, extraPatch) {
  const core = require('@dian-kit/core');
  const { DocumentType: DT, OperationType: OT } = core;
  const opts = {
    invoice: { documentType: input.documentType || DT.FACTURA_VENTA, operationType: input.operationType || OT.ESTANDAR, build: core.buildInvoiceXml },
    credit: { documentType: DT.NOTA_CREDITO, operationType: OT.NOTA_CREDITO, build: core.buildCreditNoteXml },
    debit: { documentType: DT.NOTA_DEBITO, operationType: OT.NOTA_DEBITO, build: core.buildDebitNoteXml },
  }[kind];
  const doc = kit.assembleDocument(input, {
    documentType: opts.documentType,
    operationType: opts.operationType,
    ...(kind !== 'invoice' && { billingReference: input.billingReference, discrepancyResponse: input.discrepancyResponse }),
  });
  await attachUnspscCodes(items);
  return kit.processDocument(doc, (d, uuid, ssc) => {
    let xml = injectItemCodes(stripTaxPlaceholders(opts.build(d, uuid, ssc)), items);
    xml = patchSelfPartyTax(xml, kit.pitboxSelfTax, 'AccountingSupplierParty');
    if (extraPatch) xml = extraPatch(xml);
    return xml;
  });
}

async function createInvoice(tenant, { invoiceNumber, items, resolution, customer, sale, documentType, aiu, health }) {
  const kit = getKit(tenant);
  const cfg = tenant.dian_config || {};

  // Actualizar numbering con datos de la resolución.
  // La clave técnica prioriza la de LA RESOLUCIÓN (resolution.technical_key)
  // sobre la global del tenant (cfg.technical_key): la DIAN entrega una
  // habilitación — y por lo tanto una clave técnica — separada por tipo de
  // documento (factura vs. Documento Soporte, etc.), así que la que ya
  // funciona para facturación de venta no necesariamente sirve para otro
  // tipo de documento. Si la resolución no trae una propia (caso de todas
  // las resoluciones de factura ya creadas), se cae al valor global —
  // 100% retrocompatible.
  kit.config.numbering = {
    authorizationNumber: resolution.resolution_number,
    prefix: resolution.prefix,
    startNumber: Number(resolution.from_number),
    endNumber: Number(resolution.to_number),
    startDate: parseDateCol(resolution.valid_from),
    endDate: parseDateCol(resolution.valid_to),
    technicalKey: resolution.technical_key || cfg.technical_key,
  };

  const issueDate = new Date();
  const input = {
    id: invoiceNumber,
    ...(documentType && { documentType }),
    issueDate,
    issueTime: issueDate,
    customer: buildCounterpartyData(customer, sale),
    lines: mapLines(items),
    taxTotals: buildDocumentTaxTotals(items),
    legalMonetaryTotal: buildLegalMonetaryTotal(items),
    // Contado (1) / crédito (2, con PaymentDueDate) según sale.payment_form
    // -- antes iba siempre contado/efectivo, y una factura a crédito no
    // quedaba reportada como tal para RADIAN (título valor).
    paymentMeans: dianPaymentMeans(sale, issueDate),
  };

  const discountPatch = applyGlobalDiscount(input, sale);

  // Factura electrónica en salud (consultorio oftálmico, Res. 948 de 2026):
  // periodo de la atención y pagos moderadores en el input (PrepaidAmount y
  // PayableAmount entran en el CUFE); extensión de salud, tipo de operación
  // y PrepaidPayment por parche antes de firmar. Ver
  // services/ophthalmic/healthInvoice.service.js.
  let healthPatch = null;
  if (health?.recaudo) {
    // Pago moderador al paciente (SS-Recaudo): sin periodo ni extensión de salud.
    healthPatch = (xml) => require('../ophthalmic/healthInvoice.service').patchRecaudoXml(xml, health.recaudo);
  } else if (health) {
    const day = new Date(`${health.period}T12:00:00Z`);
    input.period = { startDate: day, endDate: day };
    if (health.prepaidTotal > 0) {
      const lmt = input.legalMonetaryTotal;
      lmt.prepaidAmount = Math.min(health.prepaidTotal, lmt.payableAmount);
      lmt.payableAmount = Math.round((lmt.payableAmount - lmt.prepaidAmount) * 100) / 100;
    }
    healthPatch = (xml) => require('../ophthalmic/healthInvoice.service').patchXml(xml, health);
  }
  const patches = [aiu ? (xml) => patchAiuXml(xml, aiu) : null, discountPatch, healthPatch].filter(Boolean);
  const result = await createDocumentWithItemCodes(
    kit, 'invoice', input, items,
    patches.length ? (xml) => patches.reduce((acc, patch) => patch(acc), xml) : null
  );

  return {
    xml: result.xml,
    signedXml: result.signedXml,
    cufe: result.uuid,
    documentNumber: result.documentNumber,
  };
}

/**
 * Construye el fragmento XML de `cac:WithholdingTaxTotal` para las
 * retenciones (ReteFuente/ReteIVA/ReteICA) de un Documento Soporte.
 *
 * @dian-kit/core v1.0.1 no tiene NINGÚN soporte para WithholdingTaxTotal
 * (no aparece en su schema ni en su builder de XML) — a diferencia del CUDS
 * o el ProfileID, esto no es un bug puntual de la librería sino una
 * ausencia total, ni siquiera para factura (Sale ya tiene las columnas
 * retefuente_rate/amount desde Fase C pero nunca se envían a la DIAN). Se
 * inyecta como fragmento de texto en el XML sin firmar, mismo mecanismo que
 * ya usa createSupportDocument() para CUDS/ProfileID/StandardItemIdentification.
 *
 * Reutiliza la MISMA estructura (TaxSubtotal > TaxableAmount, TaxAmount,
 * TaxCategory > Percent, TaxScheme > ID, Name) que @dian-kit ya genera para
 * cac:TaxTotal — WithholdingTaxTotal es el mismo tipo UBL, solo cambia el
 * nombre del contenedor. IDs/Name de TaxScheme tomados literal del propio
 * TaxCodeName que exporta @dian-kit ('05' ReteIVA, '06' ReteRenta/ReteFuente,
 * '07' ReteICA).
 *
 * Base gravable: ReteFuente y ReteICA se calculan sobre la base gravable del
 * documento (subtotal); ReteIVA se calcula sobre el IVA generado, no sobre
 * el subtotal (regla estándar colombiana) -- MEJOR ESFUERZO, no verificado
 * contra un envío aceptado por la DIAN, igual que el resto de esta
 * implementación. Validar en habilitación con un caso que sí tenga
 * retención antes de dar esto por cerrado.
 *
 * `payableAmount` en LegalMonetaryTotal NO se reduce por la retención: se
 * deja el total bruto (mismo criterio que un Invoice UBL estándar, donde
 * WithholdingTaxTotal es informativo/declarativo y no altera el valor legal
 * del documento) -- también sin verificar contra un envío real.
 */
function buildWithholdingTaxTotals({ subtotal, taxAmount, retefuente_rate, retefuente_amount, reteiva_rate, reteiva_amount, reteica_rate, reteica_amount } = {}) {
  const { formatAmount, formatPercent, TaxCodeName } = require('@dian-kit/core');

  const rows = [
    { code: '06', base: Number(subtotal || 0), rate: Number(retefuente_rate || 0), amount: Number(retefuente_amount || 0) },
    { code: '05', base: Number(taxAmount || 0), rate: Number(reteiva_rate || 0), amount: Number(reteiva_amount || 0) },
    { code: '07', base: Number(subtotal || 0), rate: Number(reteica_rate || 0), amount: Number(reteica_amount || 0) },
  ].filter(r => r.amount > 0);

  if (rows.length === 0) return '';

  const totalAmount = rows.reduce((s, r) => s + r.amount, 0);
  const subtotalsXml = rows.map(r => `<cac:TaxSubtotal>` +
    `<cbc:TaxableAmount currencyID="COP">${formatAmount(r.base)}</cbc:TaxableAmount>` +
    `<cbc:TaxAmount currencyID="COP">${formatAmount(r.amount)}</cbc:TaxAmount>` +
    `<cac:TaxCategory>` +
    `<cbc:Percent>${formatPercent(r.rate)}</cbc:Percent>` +
    `<cac:TaxScheme>` +
    `<cbc:ID>${r.code}</cbc:ID>` +
    `<cbc:Name>${TaxCodeName[r.code]}</cbc:Name>` +
    `</cac:TaxScheme>` +
    `</cac:TaxCategory>` +
    `</cac:TaxSubtotal>`
  ).join('');

  return `<cac:WithholdingTaxTotal>` +
    `<cbc:TaxAmount currencyID="COP">${formatAmount(totalAmount)}</cbc:TaxAmount>` +
    subtotalsXml +
    `</cac:WithholdingTaxTotal>`;
}

/**
 * Calcula el CUDS (Código Único de Documento Soporte) según la fórmula EXACTA
 * del Anexo Técnico de Documento Soporte (Resolución 000167 de 2021, numeral
 * 14.1.1.1 y 14.1.1.3):
 *
 *   CUDS = SHA-384(NumDS + FecDS + HorDS + ValDS + CodImp + ValImp + ValTot +
 *                   NumSNO + NITABS + Software-PIN + TipoAmbiente)
 *
 * Confirmado contra el numeral 14.1.1.3 (XPath de cada campo): NumSNO viene
 * de /Invoice/cac:AccountingSupplierParty/.../cbc:CompanyID (el VENDEDOR,
 * doc.supplier acá) y NITABS de /Invoice/cac:AccountingCustomerParty/.../
 * cbc:CompanyID (TÚ, el adquirente, doc.customer acá) -- en ESE orden. La
 * versión anterior de este código invertía nitOFE/numAdq asumiendo que el
 * primer campo de identificación debía ser TÚ ("el verdadero obligado") --
 * exactamente al revés de lo que dice el Anexo -- y además reutilizaba
 * @dian-kit/core#buildCufeInput/concatenateCufeFields (pensado para el CUFE
 * de factura), que difiere del CUDS en dos puntos más, ambos causa directa
 * de la regla DSAD06 ("Valor del CUDS no está calculado correctamente"):
 *   1) el Anexo exige un ÚNICO par CodImp/ValImp -- CodImp fijo "01", ValImp
 *      = la suma del IVA (0.00 si no hay IVA) -- mientras que buildCufeInput
 *      concatena TRES pares (IVA/INC/ICA) como hace el CUFE de factura.
 *   2) el Anexo exige el PIN del software (Software-PIN, numeral 14.1.1.2:
 *      "no está en el XML") como secreto, NO la clave técnica de la
 *      resolución -- buildCufeInput usa la clave técnica para cualquier tipo
 *      de documento en su set CUFE_DOCUMENTS, que incluye (incorrectamente
 *      para este propósito) a DOCUMENTO_SOPORTE.
 *
 * ValDS/ValTot sí coinciden con los campos que ya arma buildLegalMonetaryTotal
 * (lineExtensionAmount/payableAmount) -- ese pedazo del cálculo anterior era
 * correcto por coincidir con el propio formato del CUFE genérico.
 */
function computeCuds(doc, cfg) {
  const { formatDate, formatTime, truncateDecimals, sha384 } = require('@dian-kit/core');

  const ivaAmount = doc.taxTotals
    .filter(tt => tt.subtotals.some(s => s.taxScheme.code === '01'))
    .reduce((sum, tt) => sum + tt.taxAmount, 0);

  const raw = [
    doc.id,
    formatDate(doc.issueDate),
    formatTime(doc.issueTime),
    truncateDecimals(doc.legalMonetaryTotal.lineExtensionAmount, 2),
    '01',
    truncateDecimals(ivaAmount, 2),
    truncateDecimals(doc.legalMonetaryTotal.payableAmount, 2),
    doc.supplier.identification.number,
    doc.customer.identification.number,
    cfg.software_pin,
    doc.environment,
  ].join('');

  return sha384(raw);
}

/**
 * Party del vendedor (AccountingSupplierParty) de un Documento Soporte, a
 * partir de un Supplier real. Requiere que ya haya pasado
 * supplierDianReadiness.assertReadiness() -- acá no se valida completitud,
 * solo se mapea.
 *
 * schemeID: '13' (cédula) para persona natural, '31' (NIT) para jurídica --
 * mismo criterio que usa el resto del sistema para person_type. Si
 * Supplier.document_type viene explícito (captura manual), tiene prioridad.
 */
function buildSellerFromSupplier(supplier) {
  if (supplier.country_code && String(supplier.country_code).toUpperCase() !== 'CO') {
    return {
      name: supplier.business_name || supplier.name,
      nit: supplier.tax_id,
      schemeID: supplier.document_type || (supplier.person_type === 'natural' ? '42' : '50'),
      personType: supplier.person_type,
      countryCode: String(supplier.country_code).toUpperCase(),
      city: supplier.city,
      address: supplier.address,
      email: supplier.email,
    };
  }
  const { resolveCity } = require('../../data/divipola-colombia');
  const schemeID = supplier.document_type || (supplier.person_type === 'natural' ? '13' : '31');
  const resolved = supplier.city_code ? resolveCity(supplier.city_code) : null;

  return {
    name: supplier.business_name || supplier.name,
    nit: supplier.tax_id,
    // Siempre se calcula un DV real, sin importar el tipo de documento del
    // vendedor: el Anexo Técnico (regla DSAJ25a) exige que el
    // cac:PartyTaxScheme/cbc:CompanyID/@schemeName del vendedor sea SIEMPRE
    // literal "31" en Documento Soporte (confirmado contra el ejemplo
    // oficial DocumentoSoporte-OperacionConResidente.xml, que lo deja fijo
    // en "31" aunque el vendedor sea persona natural) -- y esa misma regla
    // exige que, cuando @schemeName es "31", el DV (@schemeID) esté
    // informado y sea correcto. Antes solo se calculaba para schemeID==='31'
    // (persona jurídica), dejando el DV vacío/'0' para personas naturales.
    dv: String(computeNitCheckDigit(supplier.tax_id)),
    schemeID,
    cityCode: supplier.city_code,
    city: resolved?.cityName || supplier.city,
    dept: resolved?.departmentName,
    address: supplier.address,
    email: supplier.email,
    regimeCode: Array.isArray(supplier.fiscal_responsibilities) ? supplier.fiscal_responsibilities[0] : undefined,
  };
}

/**
 * Igual que buildSellerFromSupplier pero a partir de los datos capturados
 * ad-hoc en el modal de generación de Documento Soporte de un gasto sin
 * Supplier asociado (decisión del usuario: se permite capturar sin crear
 * la ficha, con opción de crearla después con esos mismos datos). El objeto
 * ya debe haber pasado supplierDianReadiness.assertReadiness() en el
 * controller antes de llegar acá.
 */
function buildSellerFromAdHoc(adHoc) {
  if (adHoc.country_code && String(adHoc.country_code).toUpperCase() !== 'CO') {
    return {
      name: adHoc.name,
      nit: adHoc.tax_id,
      schemeID: adHoc.document_type || (adHoc.person_type === 'natural' ? '42' : '50'),
      personType: adHoc.person_type,
      countryCode: String(adHoc.country_code).toUpperCase(),
      city: adHoc.city,
      address: adHoc.address,
      email: adHoc.email,
    };
  }
  const { resolveCity } = require('../../data/divipola-colombia');
  const schemeID = adHoc.document_type || (adHoc.person_type === 'natural' ? '13' : '31');
  const resolved = adHoc.city_code ? resolveCity(adHoc.city_code) : null;

  return {
    name: adHoc.name,
    nit: adHoc.tax_id,
    // Ver comentario en buildSellerFromSupplier() -- mismo criterio: DV real
    // siempre, sin importar el tipo de documento (regla DSAJ25a).
    dv: String(computeNitCheckDigit(adHoc.tax_id)),
    schemeID,
    cityCode: adHoc.city_code,
    city: resolved?.cityName || adHoc.city,
    dept: resolved?.departmentName,
    address: adHoc.address,
    email: adHoc.email,
    regimeCode: adHoc.regimeCode,
  };
}

/**
 * Crea y firma un Documento Soporte (tipo 05 — adquisiciones a sujetos no
 * obligados a facturar).
 *
 * IMPORTANTE — esto NO usa `kit.createInvoice()`: @dian-kit v1.0.1 solo
 * documenta/soporta `documentType` "01" y "20" ahí (`assembleDocument` fija
 * `supplier` SIEMPRE a la config de TU empresa, sin forma de invertirlo por
 * llamada). Un Documento Soporte real necesita los roles al revés — el
 * vendedor (`AccountingSupplierParty`) es el tercero NO obligado a facturar
 * del que compraste, y el adquirente (`AccountingCustomerParty`) eres TÚ,
 * quien genera el documento — así que se arma el `DianDocument` a mano con
 * las funciones de bajo nivel que sí exporta @dian-kit/core, en vez de pasar
 * por el wrapper de factura.
 *
 * También corrige el nombre del esquema del UUID: @dian-kit solo distingue
 * CUFE (factura) de CUDE (todo lo demás, incluido Documento Soporte) y
 * etiqueta este hash como "CUDE-SHA384"; la DIAN exige "CUDS-SHA384" (Código
 * Único de Documento Soporte) para el tipo 05. El VALOR del hash es correcto
 * — usa la misma fórmula de concatenación que CUFE/CUDE — solo se corrige la
 * etiqueta del esquema en el XML sin firmar, antes de firmar (cambiarlo
 * después invalidaría la firma XAdES).
 *
 * Nota: esta implementación sigue la convención de roles documentada por
 * varios proveedores de facturación electrónica para Documento Soporte
 * (Anexo Técnico DIAN, Resolución 000167 de 2021), pero no fue verificada
 * contra un envío real aceptado por la DIAN. Trate el resultado de la
 * primera prueba en el set de habilitación como la validación definitiva de
 * esta estructura, no como un hecho ya confirmado.
 *
 * `retentions` (opcional, Fase 2): { retefuente_rate, retefuente_amount,
 * reteiva_rate, reteiva_amount, reteica_rate, reteica_amount } tal cual
 * vienen de Purchase o Expense -- ver buildWithholdingTaxTotals() arriba.
 * Parámetro nuevo y opcional: no cambia el comportamiento de
 * dianAutoTestService.js, que no lo pasa.
 */
async function createSupportDocument(tenant, { documentNumber, items, resolution, seller, sale, retentions }) {
  const kit = getKit(tenant);
  const cfg = tenant.dian_config || {};
  const {
    buildInvoiceXml, formatDate,
    generateSoftwareSecurityCode, signXml, DianDocumentSchema, DocumentType,
  } = require('@dian-kit/core');

  // El Documento Soporte no tiene resolución/vigencia DIAN real (igual que
  // NC/ND — ver mismo fallback en dianService.js#sendCreditNoteRetry): estos
  // campos son opcionales en su resolución local, pero el schema de
  // @dian-kit igual exige un authorizationNumber no vacío y fechas válidas.
  // Se usan valores internos sin significado ante la DIAN (no los valida
  // para este tipo de documento).
  kit.config.numbering = {
    authorizationNumber: resolution.resolution_number || resolution.id,
    prefix: resolution.prefix,
    startNumber: Number(resolution.from_number),
    endNumber: Number(resolution.to_number),
    startDate: parseDateCol(resolution.valid_from || '2000-01-01'),
    endDate: parseDateCol(resolution.valid_to || '2100-01-01'),
    technicalKey: resolution.technical_key || cfg.technical_key,
  };

  const issueDate = new Date();
  const doc = DianDocumentSchema.parse({
    documentType: DocumentType.DOCUMENTO_SOPORTE,
    operationType: '10',
    environment: kit.config.environment,
    id: documentNumber,
    issueDate,
    issueTime: issueDate,
    currency: 'COP',
    supplier: buildCounterpartyData(seller, sale), // vendedor no obligado a facturar
    customer: buildSelfParty(cfg, tenant),          // tú, el adquirente que genera el documento
    lines: mapLines(items),
    taxTotals: buildDocumentTaxTotals(items),
    legalMonetaryTotal: buildLegalMonetaryTotal(items),
    paymentMeans: { paymentForm: '1', paymentMethod: '10' },
    // El grupo InvoicePeriod (regla DSFC01) NO va a nivel de encabezado --
    // @dian-kit solo sabe emitirlo ahí (vía este campo `period`), pero el
    // Anexo Técnico lo exige DENTRO DE CADA InvoiceLine (XPath
    // /Invoice/cac:InvoiceLine/cac:InvoicePeriod, confirmado contra el
    // ejemplo oficial DocumentoSoporte-OperacionConResidente.xml, que no
    // trae ningún InvoicePeriod de encabezado). Se omite acá a propósito y
    // se inyecta por línea más abajo, después de generar el XML.
    software: kit.config.software,
    numbering: kit.config.numbering,
  });

  const uuid = computeCuds(doc, cfg);
  const softwareSecurityCode = generateSoftwareSecurityCode(doc.software.id, doc.software.pin, doc.id);
  const providerDv = String(computeNitCheckDigit(doc.software.providerNit));
  let unsignedXml = buildInvoiceXml(doc, uuid, softwareSecurityCode)
    // addDianExtensions() de @dian-kit arma <sts:ProviderID> tomando
    // schemeID de doc.supplier.identification.dv y schemeName de
    // doc.supplier.identification.type -- correcto "por accidente" para
    // factura (donde supplier eres tú), incorrecto para Documento Soporte
    // (doc.supplier es el VENDEDOR). OJO: el ejemplo oficial "Generica.xml"
    // de la Caja de Herramientas FE (Resolución 000165, Factura) usa
    // schemeID="4" fijo, pero esa toolbox NO es la de Documento Soporte
    // (Resolución 000167) -- el propio comentario original de este archivo
    // (antes de tocarlo) ya citaba la regla DSAB22b ("DV del NIT del
    // Prestador de Servicios no está correctamente calculado"), señal de
    // que YA se había visto ese rechazo real en habilitación y se corrigió
    // calculando el DV real -- confirmado again al reintroducir "4" acá:
    // DSAB22b reapareció. Para Documento Soporte, schemeID debe ser el DV
    // real de doc.software.providerNit; schemeName sí debe ser "31" fijo
    // (ese cambio sí eliminó DSAB23 en un envío real).
    .replace(
      /<sts:ProviderID([^>]*)>/,
      (m, attrs) => `<sts:ProviderID${attrs.replace(/schemeID="[^"]*"/, `schemeID="${providerDv}"`).replace(/schemeName="[^"]*"/, 'schemeName="31"')}>`
    )
    .replace(/CUDE-SHA384/g, 'CUDS-SHA384')
    // @dian-kit no conoce el tipo 05: buildInvoiceXml cae al ProfileID
    // genérico de Factura Electrónica de Venta para cualquier documentType
    // que no reconoce (ver profileIdForDocumentType en su código fuente).
    // La DIAN exige el literal exacto de Documento Soporte (regla DSAD03).
    .replace(
      /<cbc:ProfileID>[^<]*<\/cbc:ProfileID>/,
      '<cbc:ProfileID>DIAN 2.1: documento soporte en adquisiciones efectuadas a no obligados a facturar.</cbc:ProfileID>'
    )
    // addLineNode() de @dian-kit no emite <cac:StandardItemIdentification>
    // en ningún tipo de documento -- la DIAN lo exige para Documento Soporte
    // (regla DSAZ09). Se usa el esquema "999" (numeración propia del
    // contribuyente), la convención estándar cuando no hay código UNSPSC
    // real -- MEJOR ESFUERZO, no verificado contra un envío aceptado.
    // OJO: el match tiene que quedar acotado a la <cbc:Description> que
    // vive DENTRO de <cac:Item> -- un regex global sobre todo el XML (como
    // estaba antes) también agarra cualquier otra <cbc:Description> del
    // documento (p.ej. la de <cac:DiscrepancyResponse> en la Nota de Ajuste
    // de Documento Soporte, ver createSupportDocumentAdjustment()), e
    // inyectarle StandardItemIdentification a ESA la vuelve estructuralmente
    // inválida -- exactamente el rechazo genérico de esquema ("Fallo en el
    // esquema XML del archivo") que no señala una regla de negocio puntual.
    .replace(
      /(<cac:Item>[\s\S]*?<cbc:Description>[^<]*<\/cbc:Description>)/g,
      m => `${m}<cac:StandardItemIdentification><cbc:ID schemeID="999" schemeName="Estándar de adopción del contribuyente">1</cbc:ID></cac:StandardItemIdentification>`
    )
    // Retenciones (ReteFuente/ReteIVA/ReteICA) -- ver buildWithholdingTaxTotals()
    // arriba. UBL exige que WithholdingTaxTotal vaya después de TaxTotal y
    // antes de LegalMonetaryTotal; no-op (string vacío) cuando no hay
    // retención que declarar, así que no afecta a dianAutoTestService.js.
    .replace(
      '<cac:LegalMonetaryTotal>',
      buildWithholdingTaxTotals(retentions) + '<cac:LegalMonetaryTotal>'
    )
    // El grupo InvoicePeriod (regla DSFC01) va DENTRO DE CADA InvoiceLine,
    // justo después de LineExtensionAmount -- confirmado contra el ejemplo
    // oficial "DocumentoSoporte-OperacionConResidente.xml" (que no trae
    // ningún InvoicePeriod de encabezado, solo uno por línea). @dian-kit no
    // tiene forma de emitirlo ahí, así que se inyecta por línea con /g --
    // antes se inyectaba una sola vez a nivel de encabezado (vía doc.period
    // arriba), que la DIAN no reconoce como el grupo exigido y seguía
    // rechazando por DSFC01/DSFC02/DSFC03 aunque el grupo existiera en el
    // XML. StartDate = fecha de emisión (debe coincidir con SigningTime,
    // regla DSFC02b); DescriptionCode "1"/"Por operación" = tabla 16.1.6.
    .replace(
      /(<cac:InvoiceLine>[\s\S]*?<cbc:LineExtensionAmount[^>]*>[^<]*<\/cbc:LineExtensionAmount>)/g,
      `$1<cac:InvoicePeriod><cbc:StartDate>${formatDate(issueDate)}</cbc:StartDate><cbc:DescriptionCode>1</cbc:DescriptionCode><cbc:Description>Por operación</cbc:Description></cac:InvoicePeriod>`
    );
  // Reduce el vendedor al set mínimo de elementos que exige la DIAN para
  // Documento Soporte -- ver comentario de simplifySupplierParty() arriba.
  unsignedXml = stripTaxPlaceholders(simplifySupplierParty(unsignedXml));
  if (isNonResidentSeller(seller)) unsignedXml = applyNonResidentSeller(unsignedXml, seller);
  // Tú eres el adquirente: responsabilidades y tributo reales (ver patchSelfPartyTax).
  unsignedXml = patchSelfPartyTax(unsignedXml, selfTaxInfo(cfg), 'AccountingCustomerParty');
  const { signedXml } = await signXml({
    xml: unsignedXml,
    certificate: kit.config.certificateData,
    signingTime: doc.issueDate,
  });

  return {
    xml: unsignedXml,
    signedXml,
    cufe: uuid,
    documentNumber: doc.id,
  };
}

/**
 * Nota de Ajuste al Documento Soporte — tipo DIAN 95 (Resolución 000167 de
 * 2021, art. 17: "documento electrónico ... por el cual se realizan ajustes
 * al documento soporte, por errores aritméticos o de contenido"). No es
 * nota crédito/débito de factura (tipos 91/92) ni nota de ajuste de
 * documento equivalente (tipos 93/94, que sí trae @dian-kit en su enum
 * DocumentType) — es un tipo propio que la librería no conoce.
 *
 * FASE 5 — corregido contra el Anexo Técnico oficial (Resolución 000167 de
 * 2021, §6.1.2, §8.2, §10.3.1), que la Fase 4 no había podido consultar
 * directamente: el Anexo dice explícitamente que la Nota de Ajuste al
 * Documento Soporte usa **root `<CreditNote>`** (no `<Invoice>` como asumía
 * la Fase 4) — el DS mismo es "Invoice (Invoic5)" pero su Nota de Ajuste es
 * "CreditNote", con `CreditNoteLine`/`CreditedQuantity`/`CreditNoteTypeCode`,
 * igual para el caso crédito Y el caso débito (a diferencia de NC/ND de
 * factura, para la Nota de Ajuste al Documento Soporte NO existe un root
 * `DebitNote` — el propio Anexo solo define tres documentos XML para toda
 * esta familia: Invoice, CreditNote y ApplicationResponse). Confirmado
 * también por una fuente de integración (TOTVS/Protheus DT de Nota de
 * Ajuste para Documento Soporte COL), que arma
 * `<cbc:CreditNoteTypeCode>95</cbc:CreditNoteTypeCode>` para ambos casos.
 *
 * Para lograr ese root con @dian-kit (que tampoco conoce "95" — mismo
 * problema que "05" con el Documento Soporte) se usa
 * DocumentType.NOTA_AJUSTE_CREDITO_DOC_EQUIV ("94") como placeholder en vez
 * de DOCUMENTO_SOPORTE ("05"): "94" sí es un valor válido de su schema Y
 * cae dentro del set CREDIT_NOTE_DOCUMENTS que usa `getDocumentConfig()`
 * internamente (visto en el código fuente de @dian-kit/core@1.0.1) para
 * decidir root/línea/campo de cantidad — con "94" como placeholder,
 * `buildCreditNoteXml()` ya arma root `<CreditNote>`,
 * `<cac:CreditNoteLine>`/`<cbc:CreditedQuantity>` sin ningún parche de texto,
 * y solo queda reemplazar el código de tipo "94"→"95" (mismo patrón de
 * placeholder-y-reemplazo que ya usaba la Fase 4, pero apuntando al
 * builder/placeholder correctos en vez de Invoice/"05").
 *
 * También corregido: la referencia al Documento Soporte original
 * (`BillingReference/InvoiceDocumentReference/cbc:UUID`) queda con
 * `@schemeName="CUFE-SHA384"` porque @dian-kit lo deja fijo así en su
 * builder (pensado para cuando una Nota Crédito de factura referencia una
 * factura real, identificada por CUFE) — pero el Documento Soporte que
 * referenciamos tiene CUDS, no CUFE, así que se corrige ese atributo
 * también (mismo criterio que ya se aplica al UUID del documento principal).
 *
 * `discrepancyResponse` ahora solo se emite para ajustes tipo **débito**:
 * la Fase 4 lo emitía para crédito y débito por igual "hasta ver qué
 * rechaza el set de habilitación" — una fuente de integración (comentario
 * de código fuente Protheus/TOTVS, `// DiscrepancyResponse Solo para la
 * Nota de Débito`) confirma que para esta familia de documento
 * específicamente el grupo es exclusivo de la Nota de Débito; se aplica ya
 * ese criterio en vez de esperar el rechazo.
 *
 * Sigue MEJOR ESFUERZO, no verificado contra un envío aceptado por la DIAN:
 * - El texto exacto del ProfileID para tipo 95 sigue sin confirmar contra
 *   la tabla de reglas de la sección 8.2 del Anexo (no se pudo acceder al
 *   contenido completo de esa sección, solo a su encabezado e índice) — se
 *   mantiene el literal de la Fase 4 como mejor esfuerzo. Validar en el
 *   primer envío al set de habilitación.
 * - Roles supplier/customer invertidos y fix CUDS-SHA384/
 *   StandardItemIdentification: igual que createSupportDocument(), sin
 *   cambios en esta fase.
 *
 * @param {object} original - { number, cuds, issueDate } del SupportDocument
 *   que se está ajustando (support_document_number/cuds/dian_accepted_at).
 * @param {'credit'|'debit'} adjustmentType
 */
// Códigos de la tabla oficial ConceptoNotaAjuste-2.1.gc (Caja de Herramientas
// Documento Soporte), mapeados desde el `value` de motivo que ofrece
// SupportDocumentAdjustmentModal.jsx en el frontend.
const CONCEPTO_NOTA_AJUSTE = {
  error_valor: '4', // Ajuste de precio
  devolucion: '1', // Devolución parcial de los bienes y/o no aceptación parcial del servicio
  error_datos: '5', // Otros
  valor_adicional: '4', // Ajuste de precio
  other: '5', // Otros
};

async function createSupportDocumentAdjustment(tenant, {
  documentNumber, items, resolution, seller, retentions, adjustmentType, reason, original,
}) {
  const kit = getKit(tenant);
  const cfg = tenant.dian_config || {};
  const {
    buildCreditNoteXml,
    generateSoftwareSecurityCode, signXml, DianDocumentSchema, DocumentType,
  } = require('@dian-kit/core');

  kit.config.numbering = {
    authorizationNumber: resolution.resolution_number || resolution.id,
    prefix: resolution.prefix,
    startNumber: Number(resolution.from_number),
    endNumber: Number(resolution.to_number),
    startDate: parseDateCol(resolution.valid_from || '2000-01-01'),
    endDate: parseDateCol(resolution.valid_to || '2100-01-01'),
    technicalKey: resolution.technical_key || cfg.technical_key,
  };

  const issueDate = new Date();
  const doc = DianDocumentSchema.parse({
    // Placeholder schema-válido que SÍ cae en el set CREDIT_NOTE_DOCUMENTS
    // de @dian-kit (root CreditNote) -- se corrige a "95" abajo. Ver nota
    // arriba: DOCUMENTO_SOPORTE ("05") de la Fase 4 producía root Invoice,
    // que el Anexo Técnico no contempla para la Nota de Ajuste.
    documentType: DocumentType.NOTA_AJUSTE_CREDITO_DOC_EQUIV,
    operationType: '10',
    environment: kit.config.environment,
    id: documentNumber,
    issueDate,
    issueTime: issueDate,
    currency: 'COP',
    supplier: buildCounterpartyData(seller),
    customer: buildSelfParty(cfg, tenant),
    lines: mapLines(items),
    taxTotals: buildDocumentTaxTotals(items),
    legalMonetaryTotal: buildLegalMonetaryTotal(items),
    paymentMeans: { paymentForm: '1', paymentMethod: '10' },
    // Sin InvoicePeriod -- confirmado contra el ejemplo oficial
    // "NotaDeAjuste.xml" de la Caja de Herramientas Documento Soporte: la
    // Nota de Ajuste no trae ese grupo (a diferencia del Documento Soporte
    // original, que sí lo exige con otro formato -- ver createSupportDocument()).
    // Referencia al Documento Soporte original.
    billingReference: {
      id: original.number,
      uuid: original.cuds,
      issueDate: new Date(original.issueDate),
    },
    // Antes solo se emitía para débito -- una fuente de integración de
    // terceros (comentario Protheus/TOTVS) decía que el grupo era exclusivo
    // de la Nota de Débito para esta familia de documento, pero un envío
    // real a la DIAN lo desmintió: rechazo NSBF01 ("No se encuentra el
    // grupo DiscrepancyResponse") en una nota tipo CRÉDITO -- el grupo es
    // obligatorio para los dos tipos. responseCode sale de la tabla oficial
    // ConceptoNotaAjuste-2.1.gc (Caja de Herramientas Documento Soporte):
    // 1=devolución parcial, 2=anulación, 3=rebaja/descuento, 4=ajuste de
    // precio, 5=otros -- mapeado desde el motivo que elige el usuario en
    // SupportDocumentAdjustmentModal.jsx (ver CONCEPTO_NOTA_AJUSTE arriba).
    discrepancyResponse: {
      referenceId: original.number,
      responseCode: CONCEPTO_NOTA_AJUSTE[reason] || '5',
      description: reason || `Nota de ajuste - ${adjustmentType === 'debit' ? 'débito' : 'crédito'}`,
    },
    software: kit.config.software,
    numbering: kit.config.numbering,
  });

  // Mismo cálculo de CUDS que createSupportDocument() -- ver computeCuds()
  // arriba. El Anexo Técnico (numeral 14.1.1.4) usa exactamente la misma
  // fórmula/orden de campos para la Nota de Ajuste que para el Documento
  // Soporte original, solo con XPath bajo /CreditNote en vez de /Invoice.
  const uuid = computeCuds(doc, cfg);
  const softwareSecurityCode = generateSoftwareSecurityCode(doc.software.id, doc.software.pin, doc.id);
  const providerDv = String(computeNitCheckDigit(doc.software.providerNit));
  let unsignedXml = buildCreditNoteXml(doc, uuid, softwareSecurityCode)
    // Mismo fix que createSupportDocument() -- ver comentario ahí. schemeID
    // = DV real (no "4" del ejemplo de Factura, que es otra resolución);
    // schemeName = "31" fijo.
    .replace(
      /<sts:ProviderID([^>]*)>/,
      (m, attrs) => `<sts:ProviderID${attrs.replace(/schemeID="[^"]*"/, `schemeID="${providerDv}"`).replace(/schemeName="[^"]*"/, 'schemeName="31"')}>`
    )
    .replace(/CUDE-SHA384/g, 'CUDS-SHA384')
    // El UUID del Documento Soporte referenciado en BillingReference es un
    // CUDS, no un CUFE -- @dian-kit deja ese atributo fijo en "CUFE-SHA384"
    // (pensado para NC de factura referenciando una factura real).
    .replace(
      /(<cac:BillingReference>[\s\S]*?<cbc:UUID schemeName=")CUFE-SHA384("[\s\S]*?<\/cac:BillingReference>)/,
      '$1CUDS-SHA384$2'
    )
    // Código de tipo de documento: solo el VALOR cambia, "94" (placeholder
    // schema-válido para @dian-kit, ver nota arriba) → "95" (Nota de Ajuste
    // al Documento Soporte, real ante la DIAN) -- la ETIQUETA se deja como
    // <cbc:CreditNoteTypeCode>, que es la que exige el XSD real de
    // UBL-CreditNote-2.1 para un root <CreditNote> (ver
    // XSD/maindoc/UBL-CreditNote-2.1.xsd: su secuencia solo admite
    // CreditNoteTypeCode en esa posición, no InvoiceTypeCode).
    //
    // Una fase anterior (Fase 5) había cambiado la etiqueta a
    // <cbc:InvoiceTypeCode> copiando literal el ejemplo oficial
    // "NotaDeAjuste.xml" de la Caja de Herramientas -- ese ejemplo SÍ trae
    // <cbc:InvoiceTypeCode>95</cbc:InvoiceTypeCode> con root <CreditNote>,
    // pero validando ese mismo ejemplo oficial contra el XSD real (con
    // lxml) también falla exactamente con el mismo error de esquema, así
    // que el ejemplo de la Caja de Herramientas está mal armado en este
    // punto -- no es una particularidad válida de este documento. La prueba
    // definitiva: se recuperó el XML real que la DIAN rechazó con "ZB01 —
    // Fallo en el esquema XML del archivo" (tenant_empresa_de_pruebas,
    // dian_events) y traía exactamente <cbc:InvoiceTypeCode>; parcheándolo
    // de vuelta a <cbc:CreditNoteTypeCode> pasa la validación de esquema sin
    // ningún otro error. Revertido a la etiqueta estándar.
    .replace(
      /<cbc:CreditNoteTypeCode>94<\/cbc:CreditNoteTypeCode>/,
      '<cbc:CreditNoteTypeCode>95</cbc:CreditNoteTypeCode>'
    )
    .replace(
      /<cbc:ProfileID>[^<]*<\/cbc:ProfileID>/,
      // Ni el espacio final (ejemplo oficial "NotaDeAjuste.xml") ni el punto
      // final (intento anterior, por analogía con el Documento Soporte) eran
      // correctos -- confirmado por un caso real ajeno con el mismo rechazo
      // NSAD03 (foro facturasyrespuestas.com): el literal exacto NO lleva
      // ningún carácter después de "equivalente".
      '<cbc:ProfileID>DIAN 2.1: Nota de ajuste al documento soporte en adquisiciones efectuadas a sujetos no obligados a expedir factura o documento equivalente</cbc:ProfileID>'
    )
    // Mismo bug que en createSupportDocument(): acotado a la <cbc:Description>
    // DENTRO de <cac:Item> -- acá es aún más crítico, porque un ajuste tipo
    // débito SÍ trae <cac:DiscrepancyResponse><cbc:Description>...</...> (ver
    // arriba), y un regex global le inyectaba StandardItemIdentification a
    // esa Description también, rompiendo el esquema (rechazo genérico "Fallo
    // en el esquema XML del archivo", sin regla de negocio puntual porque ni
    // siquiera es un documento bien formado según el XSD).
    .replace(
      /(<cac:Item>[\s\S]*?<cbc:Description>[^<]*<\/cbc:Description>)/g,
      m => `${m}<cac:StandardItemIdentification><cbc:ID schemeID="999" schemeName="Estándar de adopción del contribuyente">1</cbc:ID></cac:StandardItemIdentification>`
    );
  // OJO: a diferencia de createSupportDocument() (root <Invoice>), acá NO se
  // inyecta <cac:WithholdingTaxTotal> -- ese elemento está declarado en el
  // XSD de UBL-Invoice-2.1 (InvoiceType) pero NO existe en el de
  // UBL-CreditNote-2.1 (CreditNoteType, ver XSD/maindoc/UBL-CreditNote-2.1.xsd:
  // su secuencia solo admite TaxTotal/LegalMonetaryTotal en esa posición).
  // La Nota de Ajuste usa root <CreditNote> (ver nota arriba), así que
  // agregarlo ahí vuelve el XML inválido contra el esquema -- confirmado
  // reproduciendo el envío localmente y validando contra el XSD real: es
  // justo lo que produce el rechazo genérico "ZB01 — Fallo en el esquema
  // XML del archivo" (sin ninguna regla de negocio puntual) cada vez que la
  // compra/gasto ajustado tenía retefuente/reteIVA/reteICA. No hay ejemplo
  // oficial de una Nota de Ajuste con retenciones declaradas, así que se
  // omite por completo en vez de adivinar dónde sí iría.
  unsignedXml = stripTaxPlaceholders(simplifySupplierParty(unsignedXml));
  if (isNonResidentSeller(seller)) unsignedXml = applyNonResidentSeller(unsignedXml, seller);
  // Tú eres el adquirente: responsabilidades y tributo reales (ver patchSelfPartyTax).
  unsignedXml = patchSelfPartyTax(unsignedXml, selfTaxInfo(cfg), 'AccountingCustomerParty');
  unsignedXml = simplifyCustomerParty(unsignedXml);

  const { signedXml } = await signXml({
    xml: unsignedXml,
    certificate: kit.config.certificateData,
    signingTime: doc.issueDate,
  });

  return {
    xml: unsignedXml,
    signedXml,
    cufe: uuid,
    documentNumber: doc.id,
  };
}

/**
 * Envía un XML firmado a DIAN usando dian-kit.
 * Si hay test_set_id, usa SendTestSetAsync y hace polling con GetStatusZip.
 */
async function sendToDian(tenant, { signedXml, invoiceNumber, cufe, testSetId: testSetIdOverride }) {
  const cfg = tenant.dian_config || {};
  // Simulación (demo): nunca sale hacia la DIAN.
  if (isSimulation(cfg)) {
    logger.info(`[DIAN] SIMULACIÓN — ${invoiceNumber} no se envía a la DIAN`);
    return simulatedResponse(invoiceNumber, cufe);
  }
  // Prioriza el test_set_id propio de la resolución (ej. una habilitación de
  // Documento Soporte separada de la de facturación) sobre el global — mismo
  // criterio que ya aplica a technical_key en createInvoice().
  const testSetId = testSetIdOverride || cfg.test_set_id;
  const isTest = cfg.environment !== 'production';

  // Si hay servicio(s) DIAN remoto(s), usarlos (con failover en orden)
  const dianServiceUrls = parseServiceUrls(process.env.DIAN_SERVICE_URL);
  if (dianServiceUrls.length) {
    return callRemoteDianService(dianServiceUrls, '/api/dian/send', {
      config: cfg,
      signedXml,
      invoiceNumber,
      cufe,
      method: isTest && testSetId ? 'SendTestSetAsync' : 'SendBillSync',
      testSetId,
    });
  }

  // Determinar método de envío
  const sendOptions = {};
  if (isTest && testSetId) {
    sendOptions.method = 'SendTestSetAsync';
    sendOptions.testSetId = testSetId;
  }

  const kit = getKit(tenant);
  const response = await kit.send({
    xml: signedXml,
    signedXml,
    uuid: cufe,
    documentNumber: invoiceNumber,
  }, sendOptions);

  // Para SendTestSetAsync, hacer polling con GetStatusZip hasta resultado final.
  if (isTest && testSetId && response.trackId) {
    logger.info(`[DIAN] ZipKey=${response.trackId} — haciendo polling GetStatusZip...`);

    // Esperar 10s antes del primer poll (DIAN necesita tiempo para procesar)
    await new Promise(r => setTimeout(r, 10000));

    for (let i = 0; i < 30; i++) {
      try {
        const statusResp = await kit.getStatusZip(response.trackId);
        const sc = statusResp.statusCode;
        const iv = statusResp.isValid;
        logger.info(`[DIAN] Poll ${i + 1}: statusCode=${sc} isValid=${iv}`);

        // statusCode 00 = éxito
        if (iv === true || iv === 'true' || sc === '00') {
          return {
            isValid: true,
            statusCode: sc || '00',
            statusDescription: statusResp.statusDescription || 'Aceptado',
            statusMessage: 'Documento aceptado por DIAN',
            trackId: response.trackId,
            errors: statusResp.errors || [],
            raw: JSON.stringify(statusResp),
          };
        }

        // Código final — devolver. El 99 es RECHAZO ("Validación contiene
        // errores en campos mandatorios"), no "en proceso": antes se seguía
        // esperando hasta el timeout y se perdían los errores. "En proceso"
        // se reconoce por la descripción. Mismo criterio en dian-service.
        const inProcess = !sc || sc === '0' || /en proceso/i.test(String(statusResp.statusDescription || ''));
        if (!inProcess) {
          return {
            isValid: iv === true || iv === 'true',
            statusCode: sc,
            statusDescription: statusResp.statusDescription || '',
            statusMessage: statusResp.statusDescription || '',
            trackId: response.trackId,
            errors: statusResp.errors || [],
            raw: JSON.stringify(statusResp),
          };
        }

        // Si rawResponse contiene IsValid>true, detectarlo
        const raw = statusResp.rawResponse || statusResp.raw || '';
        if (raw.includes('<b:IsValid>true</b:IsValid>') || raw.includes('<b:StatusCode>00</b:StatusCode>')) {
          return {
            isValid: true,
            statusCode: '00',
            statusDescription: 'Procesado Correctamente',
            statusMessage: 'Documento aceptado por DIAN',
            trackId: response.trackId,
            errors: [],
            raw: typeof statusResp.raw === 'string' ? statusResp.raw : JSON.stringify(statusResp),
          };
        }

      } catch (pollErr) {
        logger.warn(`[DIAN] Poll ${i + 1} error: ${pollErr.message}`);
      }

      await new Promise(r => setTimeout(r, 5000));
    }

    // Timeout — devolver estado "en proceso" en vez de error
    logger.warn('[DIAN] Polling timeout — el documento fue enviado, verifique el portal DIAN');
    return {
      isValid: false,
      statusCode: 'PENDING',
      statusDescription: 'Documento enviado — verifique el portal DIAN para confirmar el estado',
      statusMessage: 'El documento fue enviado exitosamente a DIAN. El procesamiento puede tardar unos minutos.',
      trackId: response.trackId,
      errors: [],
      raw: JSON.stringify({ pending: true, trackId: response.trackId }),
    };
  }

  return {
    isValid: response.isValid,
    statusCode: response.statusCode,
    statusDescription: response.statusDescription,
    statusMessage: response.statusDescription,
    trackId: response.trackId,
    errors: response.errors,
    raw: JSON.stringify(response),
  };
}

/**
 * Consulta el estado de un documento por CUFE.
 */
async function getStatusByCufe(tenant, cufe) {
  const cfg = tenant.dian_config || {};
  if (isSimulation(cfg)) return simulatedResponse(null, cufe);

  // Igual que sendToDian()/getNumberingRange(): la IP del backend (Railway)
  // no está en la whitelist de la DIAN, así que si hay un dian-service
  // remoto configurado (la máquina propia del usuario, vía túnel Cloudflare,
  // con IP sí autorizada) se usa como proxy -- antes esta función llamaba
  // kit.getStatus() DIRECTO desde el backend sin pasar por ese proxy, a
  // diferencia de sendToDian/getNumberingRange, que sí lo hacen. La DIAN
  // responde HTTP 403 ("verifique credenciales y entorno" es el mensaje
  // genérico de @dian-kit para cualquier fallo HTTP no-200, no
  // necesariamente sobre credenciales) al pegarle desde una IP no
  // autorizada -- por eso enviar/crear documentos funcionaba pero consultar
  // estado no. dian-service.js ya expone /api/dian/get-status para esto.
  const dianServiceUrls = parseServiceUrls(process.env.DIAN_SERVICE_URL);
  let response;
  if (dianServiceUrls.length) {
    response = await callRemoteDianService(dianServiceUrls, '/api/dian/get-status', { config: cfg, cufe });
  } else {
    const kit = getKit(tenant);
    response = await kit.getStatus(cufe);
  }

  return {
    isValid: response.isValid,
    statusCode: response.statusCode,
    statusDescription: response.statusDescription,
    statusMessage: response.statusDescription,
    errors: response.errors || [],
    raw: JSON.stringify(response),
  };
}

/**
 * Parsea el XML crudo de GetNumberingRangeResponse.
 *
 * El parser de @dian-kit/core busca la etiqueta <NumberRange> con campos
 * AuthorizationNumber/StartDate/EndDate, pero la respuesta real de la DIAN
 * viene como <NumberRangeResponse> con ResolutionNumber/ValidDateFrom/
 * ValidDateTo/TechnicalKey — por eso `response.ranges` siempre salía vacío
 * aunque el XML crudo sí traía los datos. Se parsea acá directamente.
 */
function parseNumberingRanges(rawXml) {
  if (!rawXml) return [];
  try {
    const doc = new DOMParser().parseFromString(rawXml, 'text/xml');
    const nodes = doc.getElementsByTagNameNS('*', 'NumberRangeResponse');
    const ranges = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const field = (name) => {
        const el = node.getElementsByTagNameNS('*', name)[0];
        return el?.textContent?.trim() || '';
      };
      ranges.push({
        resolutionNumber: field('ResolutionNumber'),
        resolutionDate: field('ResolutionDate'),
        prefix: field('Prefix'),
        fromNumber: parseInt(field('FromNumber'), 10) || 0,
        toNumber: parseInt(field('ToNumber'), 10) || 0,
        validFrom: field('ValidDateFrom'),
        validTo: field('ValidDateTo'),
        technicalKey: field('TechnicalKey'),
      });
    }
    return ranges;
  } catch (e) {
    logger.warn('[DIAN] No se pudo parsear GetNumberingRangeResponse:', e.message);
    return [];
  }
}

/**
 * Consulta rangos de numeración autorizados en DIAN.
 * Usado para verificar conectividad y configuración.
 */
async function getNumberingRange(tenant) {
  const cfg = tenant.dian_config || {};
  if (isSimulation(cfg)) {
    throw new Error('Modo simulación: no se consulta la DIAN. Las resoluciones de simulación (prefijos SIM*) se crean solas.');
  }

  // Si hay servicio DIAN remoto, usarlo (necesario porque la IP de Railway
  // no está en whitelist de la DIAN). OJO: el microservicio remoto reenvía
  // la respuesta cruda de la DIAN pero su propio `ranges` está
  // desactualizado (siempre vacío) y no trae `raw` -- se ignora su
  // `ranges`/forma de respuesta y se re-parsea `rawResponse` acá abajo con
  // la MISMA lógica que la ruta directa, en vez de confiar en ese campo.
  const dianServiceUrls = parseServiceUrls(process.env.DIAN_SERVICE_URL);
  let response;
  if (dianServiceUrls.length) {
    const remote = await callRemoteDianService(dianServiceUrls, '/api/dian/get-numbering-range', {
      config: cfg,
    });
    response = { rawResponse: remote.rawResponse };
  } else {
    const kit = getKit(tenant);
    response = await kit.getNumberingRange();
  }

  // GetNumberingRange devuelve TODOS los rangos autorizados por la DIAN para
  // el NIT (factura, documento soporte, etc. — la respuesta no distingue el
  // tipo, solo trae prefijo/resolución), cada uno con su propia llave
  // técnica vigente. Hay que emparejar cada rango con SU resolución local
  // (por prefijo/número) para comparar y, si aplica, guardar la llave contra
  // el technical_key de ESA resolución — no siempre es el de facturación
  // global. Sin este cruce, "Usar esta llave técnica" en el rango de
  // Documento Soporte terminaría sobrescribiendo la llave de facturación.
  const { DianResolution } = require('../../models');
  const resolutions = await DianResolution.findAll({ where: { tenant_id: tenant.id } });
  const norm = (s) => (s == null ? '' : String(s).trim().toUpperCase());

  const ranges = parseNumberingRanges(response.rawResponse).map(r => {
    const matched = resolutions.find(res =>
      norm(res.prefix) === norm(r.prefix) &&
      (!res.resolution_number || norm(res.resolution_number) === norm(r.resolutionNumber))
    );
    const effectiveKey = matched?.technical_key || cfg.technical_key;
    return {
      ...r,
      matchedResolutionId: matched?.id || null,
      matchedDocumentType: matched?.document_type || null,
      technicalKeyMatches: !!effectiveKey && r.technicalKey === effectiveKey,
    };
  });

  return {
    isValid: response.isValid,
    statusCode: response.statusCode,
    statusDescription: response.statusDescription,
    statusMessage: response.statusDescription,
    isFault: !response.isValid && !!response.statusCode,
    raw: JSON.stringify(response),
    ranges,
  };
}

/**
 * Consulta un adquiriente (cliente) en la DIAN por tipo y número de
 * identificación (operación GetAcquirer). Devuelve nombre y correo de
 * recepción de facturas registrados en la DIAN.
 *
 * Usa SIEMPRE el certificado del propio tenant -- no hay credencial global
 * de plataforma a propósito: la consulta sale a nombre de quien la hace.
 * Mismo esquema de proxy que getStatusByCufe()/getNumberingRange() (la IP
 * de Railway no está en la whitelist de la DIAN).
 */
async function lookupAcquirer(tenant, { identificationType, identificationNumber }) {
  const cfg = tenant.dian_config || {};
  if (isSimulation(cfg)) {
    return { found: false, receiverName: '', receiverEmail: '', statusCode: 'SIM', message: 'Consulta a la DIAN no disponible en modo simulación' };
  }

  const dianServiceUrls = parseServiceUrls(process.env.DIAN_SERVICE_URL);
  let response;
  if (dianServiceUrls.length) {
    response = await callRemoteDianService(dianServiceUrls, '/api/dian/get-acquirer', {
      config: cfg, identificationType, identificationNumber,
    });
  } else {
    const kit = getKit(tenant);
    response = await kit.lookupBuyer({ identificationType, identificationNumber });
  }

  return {
    // Se decide por el nombre y no por statusCode: el código exacto que
    // devuelve la DIAN al encontrar el adquiriente no está documentado en
    // @dian-kit, pero sin ReceiverName no hay nada útil que autocompletar.
    found: !!response.receiverName,
    receiverName: response.receiverName || '',
    receiverEmail: response.receiverEmail || '',
    statusCode: response.statusCode,
    message: response.message,
  };
}

/**
 * Descarga el XML de un documento electrónico por su CUFE/CUDE
 * (GetXmlByDocumentKey). Mismo esquema de proxy que getStatusByCufe(): la
 * IP de Railway no está en la whitelist de la DIAN.
 * @returns {Promise<{ found: boolean, xml: string|null, code: string, message: string }>}
 */
async function getXmlByDocumentKey(tenant, cufe) {
  const cfg = tenant.dian_config || {};
  if (isSimulation(cfg)) {
    return { found: false, xml: null, code: 'SIM', message: 'Consulta a la DIAN no disponible en modo simulación' };
  }
  const dianServiceUrls = parseServiceUrls(process.env.DIAN_SERVICE_URL);
  if (dianServiceUrls.length) {
    return callRemoteDianService(dianServiceUrls, '/api/dian/get-xml-by-document-key', { config: cfg, cufe });
  }
  const core = require('@dian-kit/core');
  const { getXmlByDocumentKey: fetchXml } = require('./dianXmlByDocumentKey');
  return fetchXml(cfg, cufe, core.loadP12);
}

/**
 * Eventos RADIAN asociados a una factura (GetStatusEvent, Anexo FE 1.9
 * §7.17) — devuelve el ApplicationResponse de la DIAN en `xml`. Mismo
 * proxy por dian-service que getXmlByDocumentKey().
 * @returns {Promise<{ found: boolean, xml: string|null, code: string, message: string, errors?: string[] }>}
 */
async function getStatusEvent(tenant, cufe) {
  const cfg = tenant.dian_config || {};
  if (isSimulation(cfg)) {
    return { found: false, xml: null, code: 'SIM', message: 'Consulta a la DIAN no disponible en modo simulación' };
  }
  const dianServiceUrls = parseServiceUrls(process.env.DIAN_SERVICE_URL);
  if (dianServiceUrls.length) {
    return callRemoteDianService(dianServiceUrls, '/api/dian/get-status-event', { config: cfg, cufe });
  }
  const core = require('@dian-kit/core');
  const { getStatusEvent: fetchEvents } = require('./dianXmlByDocumentKey');
  return fetchEvents(cfg, cufe, core.loadP12);
}

/**
 * Llama al servicio DIAN remoto (Raspberry Pi / PC de respaldo), con
 * failover en orden sobre `baseUrls`.
 */
async function callRemoteDianService(baseUrls, path, body) {
  const apiKey = process.env.DIAN_API_KEY || 'pitbox-dian-2026';

  return callWithFailover(baseUrls, async (baseUrl) => {
    const url = `${baseUrl}${path}`;
    logger.info(`[DIAN Proxy] → ${url}`);

    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      // fetch solo dice "fetch failed": el servicio DIAN (túnel) no responde.
      const cause = e.cause?.code || e.cause?.message || e.message;
      throw new Error(`No se pudo conectar con el servicio DIAN (${baseUrl}): ${cause}. Verifique que dian-service esté encendido y que DIAN_SERVICE_URL en Railway tenga la URL actual del túnel.`);
    }

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`DIAN Service error ${response.status}: ${err}`);
    }

    return response.json();
  }, logger);
}

/**
 * AttachedDocument (contenedor DIAN) de una factura ya validada: la factura
 * firmada + el ApplicationResponse de la DIAN, firmado por el emisor. Es lo
 * que pide el MUV de MinSalud en `xmlFevFile` (manual API Docker FEV-RIPS).
 * Las partes (emisor y adquirente) se copian de la propia factura.
 *
 * MEJOR ESFUERZO: estructura según el anexo técnico de la DIAN (contenedor
 * de factura electrónica); validar con el MUV en pruebas antes de producción.
 */
async function buildAttachedDocument(tenant, { signedInvoiceXml, applicationResponseXml, invoiceNumber, cufe, validatedAt }) {
  const { signXml } = require('@dian-kit/core');
  const { withSimulation } = require('./dianSimulation');
  const kit = getKit(withSimulation(tenant));
  const pick = (xml, re) => (xml.match(re) || [])[1] || '';
  const supplierTax = pick(signedInvoiceXml, /<cac:AccountingSupplierParty>[\s\S]*?(<cac:PartyTaxScheme>[\s\S]*?<\/cac:PartyTaxScheme>)/);
  const customerTax = pick(signedInvoiceXml, /<cac:AccountingCustomerParty>[\s\S]*?(<cac:PartyTaxScheme>[\s\S]*?<\/cac:PartyTaxScheme>)/);
  const profileExecution = pick(signedInvoiceXml, /<cbc:ProfileExecutionID>([^<]*)<\/cbc:ProfileExecutionID>/) || '2';
  const issueDate = pick(signedInvoiceXml, /<cbc:IssueDate>([^<]*)<\/cbc:IssueDate>/);
  const when = new Date(validatedAt || Date.now());
  const local = new Date(when.getTime() - 5 * 3600 * 1000).toISOString();
  const day = local.slice(0, 10);
  const time = `${local.slice(11, 19)}-05:00`;
  const cdata = (s) => `<![CDATA[${String(s).replace(/^<\?xml[^>]*\?>\s*/, '').replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>'
    + '<AttachedDocument xmlns="urn:oasis:names:specification:ubl:schema:xsd:AttachedDocument-2"'
    + ' xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"'
    + ' xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"'
    + ' xmlns:ccts="urn:un:unece:uncefact:data:specification:CoreComponentTypeSchemaModule:2"'
    + ' xmlns:ds="http://www.w3.org/2000/09/xmldsig#"'
    + ' xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"'
    + ' xmlns:xades="http://uri.etsi.org/01903/v1.3.2#" xmlns:xades141="http://uri.etsi.org/01903/v1.4.1#">'
    + '<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent><!--FIRMA DIGITAL XAdES-BES AQUÍ--></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>'
    + '<cbc:UBLVersionID>UBL 2.1</cbc:UBLVersionID>'
    + '<cbc:CustomizationID>Documentos adjuntos</cbc:CustomizationID>'
    + '<cbc:ProfileID>Factura Electrónica de Venta</cbc:ProfileID>'
    + `<cbc:ProfileExecutionID>${escXml(profileExecution)}</cbc:ProfileExecutionID>`
    + `<cbc:ID>${escXml(invoiceNumber)}</cbc:ID>`
    + `<cbc:IssueDate>${day}</cbc:IssueDate><cbc:IssueTime>${time}</cbc:IssueTime>`
    + '<cbc:DocumentType>Contenedor de Factura Electrónica</cbc:DocumentType>'
    + `<cbc:ParentDocumentID>${escXml(invoiceNumber)}</cbc:ParentDocumentID>`
    + `<cac:SenderParty>${supplierTax}</cac:SenderParty>`
    + `<cac:ReceiverParty>${customerTax}</cac:ReceiverParty>`
    + '<cac:Attachment><cac:ExternalReference><cbc:MimeCode>text/xml</cbc:MimeCode><cbc:EncodingCode>UTF-8</cbc:EncodingCode>'
    + `<cbc:Description>${cdata(signedInvoiceXml)}</cbc:Description></cac:ExternalReference></cac:Attachment>`
    + '<cac:ParentDocumentLineReference><cbc:LineID>1</cbc:LineID><cac:DocumentReference>'
    + `<cbc:ID>${escXml(invoiceNumber)}</cbc:ID><cbc:UUID schemeName="CUFE-SHA384">${escXml(cufe)}</cbc:UUID>`
    + `<cbc:IssueDate>${escXml(issueDate || day)}</cbc:IssueDate><cbc:DocumentType>ApplicationResponse</cbc:DocumentType>`
    + '<cac:Attachment><cac:ExternalReference><cbc:MimeCode>text/xml</cbc:MimeCode><cbc:EncodingCode>UTF-8</cbc:EncodingCode>'
    + `<cbc:Description>${cdata(applicationResponseXml)}</cbc:Description></cac:ExternalReference></cac:Attachment>`
    + '<cac:ResultOfVerification><cbc:ValidatorID>Unidad Especial Dirección de Impuestos y Aduanas Nacionales</cbc:ValidatorID>'
    + `<cbc:ValidationResultCode>02</cbc:ValidationResultCode><cbc:ValidationDate>${day}</cbc:ValidationDate><cbc:ValidationTime>${time}</cbc:ValidationTime>`
    + '</cac:ResultOfVerification></cac:DocumentReference></cac:ParentDocumentLineReference>'
    + '</AttachedDocument>';
  const { signedXml } = await signXml({ xml, certificate: kit.config.certificateData, signingTime: when });
  return signedXml;
}

module.exports = {
  buildAttachedDocument,
  applyGlobalDiscount,
  buildLegalMonetaryTotal,
  getKit,
  invalidateKit,
  createInvoice,
  createDocumentWithItemCodes,
  injectItemCodes,
  patchSelfPartyTax,
  buildSelfParty,
  createSupportDocument,
  createSupportDocumentAdjustment,
  sendToDian,
  getStatusByCufe,
  getXmlByDocumentKey,
  getStatusEvent,
  getNumberingRange,
  lookupAcquirer,
  computeNitCheckDigit,
  mapLines,
  buildDocumentTaxTotals,
  buildWithholdingTaxTotals,
  buildSellerFromSupplier,
  buildSellerFromAdHoc,
  computeNitCheckDigit,
  parseDateCol,
};
