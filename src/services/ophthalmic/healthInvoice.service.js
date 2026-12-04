// backend/src/services/ophthalmic/healthInvoice.service.js
//
// Consultorio, Fase 6 — factura electrónica de venta en salud (Res. 948 de
// 2026, DT2 v001). La factura sale por el camino normal de Ventas/DIAN; aquí
// se decide qué lleva de más y se arma el parche del XML (antes de firmar,
// mismo mecanismo que la factura AIU):
//
//   - CustomizationID = tipo de operación del sector salud (SS-CUFE…).
//   - UBLExtension[2] "CustomTagGeneral/Interoperabilidad" con CODIGO_PRESTADOR,
//     MODALIDAD_PAGO, COBERTURA_PLAN_BENEFICIOS, NUMERO_CONTRATO (CUCON),
//     NUMERO_POLIZA y FACTURA_SIN_CONTRATO.
//   - cac:PrepaidPayment por concepto de recaudo (copago, cuota moderadora…)
//     y LegalMonetaryTotal/PrepaidAmount (va en el input del kit porque el
//     PayableAmount entra en el CUFE).
//   - cac:InvoicePeriod con la fecha de la atención.
//
// Los datos se congelan en oc_charges.health_snapshot al cobrar (snapshotFor).

const hb = require('../../data/ophthalmic/healthBilling');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const text = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };

/**
 * Datos de la factura en salud de un cobro. Lanza 400 si la combinación no
 * es válida (tabla coberturaPlan) o falta el contrato / su justificación.
 *
 * @param {object} p
 * @param {object} p.settings   oc_settings de la sede (reps_code, health_billing_enabled)
 * @param {'patient'|'payer'} p.billedTo
 * @param {object|null} p.contract  contrato vigente (payerContracts.dto) o null
 * @param {object} p.body       { no_contract_reason, payment_modality, coverage, policy_number, authorization_number }
 * @param {string} p.userType   tipoUsuario de la atención
 * @param {string} p.concept    conceptoRecaudo ('01','02','03','05')
 * @param {number} p.copayAmount
 * @param {string} p.serviceDate 'YYYY-MM-DD' de la atención
 */
function snapshotFor({ settings, billedTo, contract, body = {}, userType, concept, copayAmount, serviceDate }) {
  if (!settings?.health_billing_enabled) return null;
  const reps = String(settings.reps_code || '').replace(/\D/g, '');
  if (reps.length !== 12) throw httpError(409, 'Configura el código de habilitación REPS (12 dígitos) de la sede: va en la factura en salud');

  let modality;
  let coverage;
  let noContract = null;
  let rUserType = userType;
  if (billedTo === 'patient') {
    // Paciente particular (ejemplo oficial de MinSalud): cobertura 15, pago
    // por evento, sin contrato por "atención a pacientes particulares".
    modality = '04';
    coverage = '15';
    noContract = '07';
    rUserType = '12';
  } else if (contract) {
    modality = contract.payment_modality;
    coverage = contract.coverage;
  } else {
    noContract = hb.codes(hb.NO_CONTRACT_REASONS).includes(body.no_contract_reason) ? body.no_contract_reason : null;
    if (!noContract) throw httpError(400, 'Elige el contrato con el pagador o el motivo de la factura sin contrato');
    modality = hb.codes(hb.PAYMENT_MODALITIES).includes(body.payment_modality) ? body.payment_modality : null;
    coverage = hb.codes(hb.COVERAGES).includes(body.coverage) ? body.coverage : null;
    if (!modality || !coverage) throw httpError(400, 'Sin contrato, elige la modalidad de pago y la cobertura');
  }
  const errors = hb.coverageErrors({ coverage, userType: rUserType, modality, concept });
  if (errors.length) throw httpError(400, errors.join('. '));

  const cucon = contract?.cucon || null;
  const policy = ['04', '10', '11', '12'].includes(coverage) ? (contract?.policy_number || text(body.policy_number, 60)) : null;
  if (cucon && policy) throw httpError(400, 'La factura no lleva a la vez número de contrato y de póliza');
  const amount = round2(copayAmount || 0);
  return {
    spec_version: hb.SPEC_VERSION,
    operation: 'SS-CUFE',
    provider_code: reps,
    payment_modality: modality,
    coverage,
    cucon,
    contract_id: contract?.id || null,
    policy_number: policy,
    // Contrato aún sin CUCON (SIIFA lo exige según su cronograma): NUMERO_CONTRATO
    // vacío y sin motivo "sin contrato" — el MUV lo deja como notificación (DND129).
    no_contract_reason: cucon ? null : noContract,
    user_type: rUserType,
    concept: concept || '05',
    copay_amount: amount,
    authorization_number: text(body.authorization_number, 30),
    service_date: serviceDate,
  };
}

/** Pagos anticipados de la factura (PrepaidPayment): uno por concepto. */
function prepaidPayments(snap, receivedDate) {
  if (snap.concept && snap.concept !== '05' && Number(snap.copay_amount) > 0) {
    return [{ concept: snap.concept, amount: round2(snap.copay_amount), date: receivedDate }];
  }
  // Sin recaudo: el ejemplo oficial lleva un PrepaidPayment 05 en cero.
  return [{ concept: '05', amount: 0, date: receivedDate }];
}

function extensionXml(snap) {
  const info = (name, value, scheme = null) => {
    const attrs = scheme ? ` schemeID="${esc(scheme.id)}" schemeName="${esc(scheme.name)}"` : '';
    return `<AdditionalInformation><Name>${name}</Name><Value${attrs}>${esc(value)}</Value></AdditionalInformation>`;
  };
  const items = [
    info('CODIGO_PRESTADOR', snap.provider_code.slice(0, 10)),
    info('MODALIDAD_PAGO', hb.label(hb.PAYMENT_MODALITIES, snap.payment_modality), { id: snap.payment_modality, name: 'salud_modalidad_pago.gc' }),
    info('COBERTURA_PLAN_BENEFICIOS', hb.label(hb.COVERAGES, snap.coverage), { id: snap.coverage, name: 'salud_cobertura.gc' }),
    info('NUMERO_CONTRATO', snap.cucon || ''),
    info('NUMERO_POLIZA', snap.policy_number || ''),
  ];
  if (!snap.cucon && snap.no_contract_reason) {
    items.push(info('FACTURA_SIN_CONTRATO', hb.label(hb.NO_CONTRACT_REASONS, snap.no_contract_reason).toUpperCase(), { id: snap.no_contract_reason, name: 'salud_facturaSinContrato.gc' }));
  }
  return '<ext:UBLExtension><ext:ExtensionContent><CustomTagGeneral>'
    + '<Name>Responsable</Name><Value>url www.minsalud.gov.co</Value>'
    + `<Name>Tipo, identificador:año del acto administrativo</Name><Value>${esc(hb.ACT_REFERENCE)}</Value>`
    + '<Interoperabilidad><Group schemeName="Sector Salud"><Collection schemeName="Usuario">'
    + items.join('')
    + '</Collection></Group></Interoperabilidad></CustomTagGeneral></ext:ExtensionContent></ext:UBLExtension>';
}

function prepaidXml(payments, currency = 'COP') {
  return payments.map((p, i) => '<cac:PrepaidPayment>'
    + `<cbc:ID schemeID="${esc(p.concept)}">${i + 1}</cbc:ID>`
    + `<cbc:PaidAmount currencyID="${currency}">${Number(p.amount).toFixed(2)}</cbc:PaidAmount>`
    + `<cbc:ReceivedDate>${esc(p.date)}</cbc:ReceivedDate>`
    + '</cac:PrepaidPayment>').join('');
}

/**
 * Parche del XML sin firmar. `health` = { snapshot, prepaid }. La firma va
 * después en la extensión con el marcador, así que la de salud queda como
 * UBLExtension[2] (DT2).
 */
function patchXml(xml, health) {
  let out = xml.replace(/<cbc:CustomizationID>[^<]*<\/cbc:CustomizationID>/, `<cbc:CustomizationID>${health.snapshot.operation}</cbc:CustomizationID>`);
  const firstExtEnd = out.indexOf('</ext:UBLExtension>');
  if (firstExtEnd < 0) throw new Error('XML sin UBLExtensions: no se puede agregar la extensión de salud');
  const at = firstExtEnd + '</ext:UBLExtension>'.length;
  out = out.slice(0, at) + extensionXml(health.snapshot) + out.slice(at);
  // Primer elemento de nivel documento que va después de PrepaidPayment (UBL 2.1).
  const m = out.match(/<cac:(AllowanceCharge|TaxTotal|LegalMonetaryTotal)[\s>/]/);
  if (!m) throw new Error('XML sin totales: no se puede agregar el pago anticipado');
  const pos = m.index;
  return out.slice(0, pos) + prepaidXml(health.prepaid) + out.slice(pos);
}

/**
 * Datos de salud de una venta (para dianService): null si no es una factura
 * en salud del consultorio. Corre con el schema del tenant ya fijado.
 */
async function forSale(sale) {
  let charge;
  try {
    const { OcCharge, OcEncounter, OcClinicalRecord } = require('../../models/ophthalmic/OphthalmicModels');
    charge = await OcCharge.findOne({ where: { tenant_id: sale.tenant_id, sale_id: sale.id }, order: [['created_at', 'DESC']] });
    if (!charge) {
      // Factura del pago moderador al paciente (SS-Recaudo): sin extensión de
      // salud; el ítem identifica a la EPS como mandante (DT2 §9.c).
      const copayCharge = await OcCharge.findOne({ where: { tenant_id: sale.tenant_id, copay_sale_id: sale.id }, order: [['created_at', 'DESC']] });
      if (!copayCharge) return null;
      const { Customer } = require('../../models');
      const payer = await Customer.findOne({ where: { id: copayCharge.customer_id }, attributes: ['id', 'tax_id', 'business_name', 'first_name', 'last_name'] });
      return {
        recaudo: {
          concept: copayCharge.copay_concept,
          payer_sale_id: copayCharge.sale_id,
          mandante_nit: String(payer?.tax_id || '').replace(/[^0-9]/g, '') || null,
          mandante_name: payer ? (payer.business_name || [payer.first_name, payer.last_name].filter(Boolean).join(' ')) : null,
        },
      };
    }
    if (!charge.health_snapshot) return null;
    const snap = charge.health_snapshot;
    // CUPS de la consulta (firmada) como código del ítem, si ya hay historia.
    let cups = null;
    if (charge.encounter_id) {
      const enc = await OcEncounter.findOne({ where: { id: charge.encounter_id, tenant_id: sale.tenant_id }, attributes: ['id'] });
      const rec = enc && await OcClinicalRecord.findOne({ where: { tenant_id: sale.tenant_id, encounter_id: enc.id }, order: [['version', 'DESC']], attributes: ['rips'] });
      cups = rec?.rips?.cups_code || null;
    }
    const receivedDate = new Date(charge.created_at || Date.now()).toISOString().slice(0, 10);
    return {
      snapshot: snap,
      prepaid: prepaidPayments(snap, receivedDate),
      prepaidTotal: round2(prepaidPayments(snap, receivedDate).reduce((s, p) => s + p.amount, 0)),
      period: snap.service_date || receivedDate,
      cups,
      product_id: charge.product_id,
    };
  } catch (err) {
    // Sin las tablas del consultorio (empresa sin el módulo): no es factura en salud.
    if (err?.original?.code === '42P01' || err?.parent?.code === '42P01') return null;
    throw err;
  }
}

/**
 * Parche de la factura SS-Recaudo (pago moderador al paciente): tipo de
 * operación y, en cada ítem, el grupo de mandato con el NIT de la EPS
 * (cac:InformationContentProviderParty, al final de cac:Item según UBL 2.1).
 */
function patchRecaudoXml(xml, recaudo) {
  let out = xml.replace(/<cbc:CustomizationID>[^<]*<\/cbc:CustomizationID>/, '<cbc:CustomizationID>SS-Recaudo</cbc:CustomizationID>');
  if (recaudo?.mandante_nit) {
    const { computeNitCheckDigit } = require('../dian/dianKitAdapter');
    const dv = typeof computeNitCheckDigit === 'function' ? String(computeNitCheckDigit(recaudo.mandante_nit)) : '';
    const party = '<cac:InformationContentProviderParty><cac:PowerOfAttorney><cac:AgentParty><cac:PartyIdentification>'
      + `<cbc:ID schemeAgencyID="195" schemeAgencyName="CO, DIAN (Dirección de Impuestos y Aduanas Nacionales)"${dv ? ` schemeID="${dv}"` : ''} schemeName="31">${esc(recaudo.mandante_nit)}</cbc:ID>`
      + '</cac:PartyIdentification></cac:AgentParty></cac:PowerOfAttorney></cac:InformationContentProviderParty>';
    out = out.replace(/<\/cac:Item>/g, `${party}</cac:Item>`);
  }
  return out;
}

module.exports = { snapshotFor, prepaidPayments, extensionXml, prepaidXml, patchXml, patchRecaudoXml, forSale };
