// backend/src/services/dian/dianService.js
/**
 * Servicio principal DIAN — migrado a dian-kit SDK
 * Orquesta: dian-kit (XML + firma + envío) → persistencia
 */

const dianKit = require('./dianKitAdapter');
const { sequelize } = require('../../config/database');
const logger = require('../../config/logger');
const { assertReadiness: assertCustomerDianReadiness } = require('./customerDianReadiness');
const { collapseComboLinesForDian } = require('../../utils/comboLines');
const { dianPaymentMeans } = require('../sales/paymentTerms.service');
const { withSimulation, isSimulation, simulationConfig, ensureSimulationResolutions } = require('./dianSimulation');

/* ──────────────────────────────────────────────────────────
 * Extrae configuración DIAN del tenant y valida campos
 * ────────────────────────────────────────────────────────── */
function extractDianConfig(tenant) {
  // Modo simulación: lo que falte se completa con datos de demostración.
  const cfg = simulationConfig(tenant);
  const required = [
    'nit', 'dv', 'company_name',
    'software_id', 'software_pin', 'software_provider_nit',
    'technical_key',
  ];
  const missing = required.filter(k => !cfg[k]);
  if (missing.length) {
    throw new Error(`Configuración DIAN incompleta para tenant ${tenant.id}. Faltan: ${missing.join(', ')}`);
  }
  return cfg;
}

/* ──────────────────────────────────────────────────────────
 * Arma el mensaje de rechazo: la DIAN casi siempre manda un
 * statusDescription genérico ("Validación contiene errores en campos
 * mandatorios") y el detalle real de qué campo(s) fallaron viene en
 * dianResponse.errors ([{code, description}]). Se concatena todo en un
 * solo string — la primera línea (el genérico) es lo que muestra
 * getPrimaryDianReason() del frontend, y el resto queda disponible
 * detrás de "Ver detalle completo" en DianDetailPanel.
 * ────────────────────────────────────────────────────────── */
function buildRejectionMessage(dianResponse) {
  const lines = [dianResponse.statusMessage || dianResponse.statusDescription];
  for (const err of dianResponse.errors || []) {
    const label = err.code ? `${err.code}: ` : '';
    lines.push(`${label}${err.description || err.message || ''}`);
  }
  return lines.filter(Boolean).join('\n');
}

/* ──────────────────────────────────────────────────────────
 * Obtiene o incrementa el consecutivo de la resolución
 * ────────────────────────────────────────────────────────── */
/**
 * Sede con la que se numera un documento de venta (factura / nota) ante la
 * DIAN -- getNextConsecutive exige una. Si el documento no la tiene (ventas
 * anteriores a las sedes, o creadas por super_admin, cuyo req.branch_id es
 * null) se resuelve en este orden y se guarda en la venta:
 *   1. sede de su bodega
 *   2. sede de la factura de referencia (notas crédito/débito)
 *   3. sede principal activa del tenant
 * Si nada aplica devuelve null y getNextConsecutive falla con su mensaje.
 */
async function resolveDocumentBranchId(sale, tenantId, transaction) {
  if (sale.branch_id) return sale.branch_id;
  const { Sale, Warehouse, Branch } = require('../../models');

  let branchId = null;
  if (sale.warehouse_id) {
    const warehouse = await Warehouse.findByPk(sale.warehouse_id, { attributes: ['branch_id'], transaction });
    branchId = warehouse?.branch_id || null;
  }
  if (!branchId && sale.reference_sale_id) {
    const reference = await Sale.findByPk(sale.reference_sale_id, { attributes: ['branch_id'], transaction });
    branchId = reference?.branch_id || null;
  }
  if (!branchId) {
    const main = await Branch.findOne({
      where: { tenant_id: tenantId, is_active: true },
      order: [['is_main', 'DESC'], ['created_at', 'ASC']],
      attributes: ['id'],
      transaction,
    });
    branchId = main?.id || null;
  }

  if (branchId && sale.id) {
    await Sale.update({ branch_id: branchId }, { where: { id: sale.id }, transaction });
    logger.info(`[DIAN] Documento ${sale.sale_number} sin sede: se asigna la sede ${branchId}`);
  }
  return branchId;
}

async function getNextConsecutive(tenantId, branchId, isTest = false, transaction, existingInvoiceNumber = null, documentType = 'invoice') {
  const { DianResolution } = require('../../models');

  if (!branchId) {
    throw new Error('No se puede generar el consecutivo DIAN sin una sede (branch_id) definida.');
  }

  const findResolution = () => DianResolution.findOne({
    where: { tenant_id: tenantId, branch_id: branchId, is_active: true, is_test: isTest, document_type: documentType },
    transaction,
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
  });
  let resolution = await findResolution();

  // Modo simulación: si la sede no tiene resolución, se crean las de
  // simulación (prefijos SIM*) en vez de fallar — ver dianSimulation.js.
  if (!resolution) {
    const { Tenant } = require('../../models');
    const tenant = await Tenant.findByPk(tenantId, { attributes: ['id', 'dian_config'], transaction });
    if (isSimulation(tenant) && await ensureSimulationResolutions(tenantId, { transaction, branchId })) {
      resolution = await findResolution();
    }
  }

  const docLabel = {
    invoice: 'de facturación',
    credit_note: 'de nota crédito',
    debit_note: 'de nota débito',
    support_document: 'de Documento Soporte',
    support_document_adjustment: 'de Nota de Ajuste al Documento Soporte',
    payroll: 'de nómina electrónica',
  }[documentType] || 'para este tipo de documento';
  if (!resolution) {
    const ownResolutionHint = documentType === 'invoice'
      ? ''
      : ' Este tipo de documento requiere su propia resolución de numeración, distinta a la de facturación.';
    throw new Error(`No existe resolución DIAN ${docLabel} ${isTest ? 'de pruebas ' : ''}activa para esta sede.${ownResolutionHint} Regístrala en Ajustes → Facturación Electrónica DIAN → Resoluciones.`);
  }

  // from/to/current_number son BIGINT y pg los devuelve como string: sin
  // Number(), "6" > "500" da true (comparación lexicográfica) y la
  // resolución parece agotada con el consecutivo en 6-9, 60-99, etc.
  const fromNumber = Number(resolution.from_number);
  const toNumber = Number(resolution.to_number);
  const currentNumber = Number(resolution.current_number);

  // Reintento de una venta que ya tenía número asignado (rechazada o con
  // error en un envío anterior): se reutiliza el mismo consecutivo en vez
  // de tomar uno nuevo — una factura no debe consumir numeración adicional
  // solo porque el intento anterior falló.
  if (existingInvoiceNumber && existingInvoiceNumber.startsWith(resolution.prefix)) {
    const existing = parseInt(existingInvoiceNumber.slice(resolution.prefix.length), 10);
    if (!Number.isNaN(existing) && existing >= fromNumber && existing < currentNumber) {
      return { consecutive: existing, invoiceNumber: existingInvoiceNumber, resolution };
    }
  }

  if (currentNumber > toNumber) {
    throw new Error(`Se agotó el rango de numeración DIAN (hasta ${toNumber}).`);
  }

  const today = new Date().toISOString().split('T')[0];
  if (today > resolution.valid_to) {
    throw new Error(`La resolución DIAN venció el ${resolution.valid_to}.`);
  }

  const consecutive = currentNumber;
  await resolution.increment('current_number', { transaction });

  return {
    consecutive,
    invoiceNumber: `${resolution.prefix}${consecutive}`,
    resolution,
  };
}

/**
 * Copia los datos actuales del Customer al snapshot customer_* de la venta
 * (en BD y en el objeto `sale` en memoria). Solo para facturas no aceptadas:
 * una aceptada ya es inmutable. Sin customer_id (consumidor final / datos
 * escritos a mano) se deja el snapshot como está.
 */
async function refreshCustomerSnapshot(sale, transaction) {
  if (!sale.customer_id || sale.dian_status === 'accepted') return;
  const { Sale, Customer } = require('../../models');
  const customer = await Customer.findOne({ where: { id: sale.customer_id, tenant_id: sale.tenant_id }, transaction });
  if (!customer) return;

  const fullName = [customer.first_name, customer.last_name].filter(Boolean).join(' ');
  const snapshot = {
    customer_name: customer.business_name || fullName || sale.customer_name,
    customer_tax_id: customer.tax_id,
    customer_email: customer.email || sale.customer_email,
    customer_phone: customer.phone || customer.mobile || sale.customer_phone,
    customer_address: customer.address || sale.customer_address,
    customer_city_code: customer.city_code,
    customer_city_name: customer.city,
    customer_department_name: customer.state,
    customer_document_type: customer.document_type,
  };
  const changed = Object.keys(snapshot).filter((k) => (snapshot[k] ?? null) !== (sale[k] ?? null));
  if (!changed.length) return;

  await Sale.update(snapshot, { where: { id: sale.id }, transaction });
  if (typeof sale.set === 'function') sale.set(snapshot, { raw: true });
  else Object.assign(sale, snapshot);
  logger.info(`[DIAN] Venta ${sale.sale_number}: datos del cliente actualizados antes del envío (${changed.join(', ')})`);
}

/* ──────────────────────────────────────────────────────────
 * sendInvoiceToDian – Función principal
 * ────────────────────────────────────────────────────────── */
async function sendInvoiceToDian(sale, tenant) {
  tenant = withSimulation(tenant); // modo simulación: datos/certificado de demo (dianSimulation.js)
  const { Sale, DianEvent } = require('../../models');
  const transaction = await sequelize.transaction();

  try {
    const dianCfg = extractDianConfig(tenant);
    const isTest = dianCfg.environment !== 'production';

    if (sale.document_type !== 'factura') {
      logger.info(`[DIAN] Documento ${sale.sale_number} tipo ${sale.document_type} — NO se envía a DIAN`);
      await Sale.update({ dian_status: 'not_applicable' }, { where: { id: sale.id }, transaction });
      await transaction.commit();
      return { sent: false, reason: 'not_applicable' };
    }

    // El XML se arma con el snapshot customer_* de la venta. Si la DIAN la
    // rechazó por datos del comprador (NIT, tipo de documento, ciudad...) y se
    // corrigió la ficha del cliente, el reintento debe salir con los datos
    // corregidos -- antes reenviaba el snapshot viejo.
    await refreshCustomerSnapshot(sale, transaction);

    // Cortar acá si faltan datos DIAN del comprador (ciudad DIVIPOLA, tipo
    // de identificación) — antes de consumir un consecutivo, no después.
    assertCustomerDianReadiness(sale);

    // Si esta venta ya tuvo un intento previo (rechazado o con error) que le
    // asignó un número, se reutiliza en el reintento en vez de tomar uno nuevo.
    const reusableNumber = (sale.dian_invoice_number && sale.dian_status && sale.dian_status !== 'accepted')
      ? sale.dian_invoice_number
      : null;

    const branchId = await resolveDocumentBranchId(sale, tenant.id, transaction);
    const { consecutive, invoiceNumber, resolution } = await getNextConsecutive(
      tenant.id, branchId, isTest, transaction, reusableNumber
    );

    await Sale.update(
      { dian_status: 'sending', dian_invoice_number: invoiceNumber },
      { where: { id: sale.id }, transaction }
    );

    // Se libera la transacción ANTES de hablar con la DIAN. Antes quedaba
    // abierta durante createInvoice + sendToDian (hasta 60s en SendBillSync y
    // varios minutos con el polling de SendTestSetAsync): la conexión quedaba
    // "idle in transaction" con el FOR UPDATE de la resolución tomado. Neon /
    // la red terminaban matando esa conexión y el COMMIT fallaba con "Client
    // has encountered a connection error and is not queryable"; mientras
    // tanto, toda otra factura de la misma sede quedaba bloqueada esperando
    // el lock y agotando el pool (=> 500 en otros endpoints). El consecutivo
    // queda asignado al documento y un reintento lo reutiliza (ver
    // getNextConsecutive / reusableNumber), así que no se pierde numeración.
    await transaction.commit();

    // Las líneas que el cliente rechazó en una cotización aprobada a medias
    // no se facturan: confirm() no les descuenta stock, generateSaleEntry no
    // las contabiliza y respondPublicQuoteBody ya las sacó de total_amount.
    // Antes llegaban igual al XML (y a sus totales) -- ahora se excluyen.
    // Combos configurados como "solo nombre y total" van como una línea por
    // tarifa de impuesto (ver utils/comboLines.js) -- el PDF muestra lo mismo.
    let items = collapseComboLinesForDian(
      (sale.items || []).filter(i => i.approval_status !== 'rechazado')
    );

    // Factura AIU: líneas de Administración, Imprevistos y Utilidad (IVA solo
    // en la Utilidad) y tipo de operación 09 -- ver dianKitAdapter.createInvoice.
    let aiu = null;
    if (sale.aiu_enabled) {
      const { aiuDianLines } = require('../sales/aiu.service');
      items = [...items, ...aiuDianLines(sale)];
      aiu = { object: sale.aiu_object || '' };
    }

    // Factura electrónica en salud del consultorio oftálmico (Fase 6): el
    // cobro dejó los datos en oc_charges.health_snapshot. El código del ítem
    // de la consulta es el CUPS (como en el ejemplo oficial de MinSalud).
    const health = await require('../ophthalmic/healthInvoice.service').forSale(sale);
    if (health?.cups) {
      items = items.map((it) => (it.product_id === health.product_id
        ? { ...(it.get ? it.get({ plain: true }) : it), product_sku: health.cups, unspsc_code: null }
        : it));
    }

    // Usar dian-kit para generar y firmar el XML
    const { signedXml, cufe } = await dianKit.createInvoice(tenant, {
      invoiceNumber,
      items,
      resolution,
      sale,
      aiu,
      health,
    });

    // Enviar a DIAN
    const dianResponse = await dianKit.sendToDian(tenant, {
      signedXml,
      invoiceNumber,
      cufe,
    });

    const accepted = dianResponse.isValid || dianResponse.statusCode === '00';
    const dianStatus = accepted ? 'accepted' : 'rejected';

    await Sale.update({
      dian_invoice_number: invoiceNumber,
      cufe,
      dian_status: dianStatus,
      dian_response: dianResponse,
      dian_sent_at: new Date(),
      dian_accepted_at: accepted ? new Date() : null,
      dian_error_message: accepted ? null : buildRejectionMessage(dianResponse),
    }, { where: { id: sale.id } });

    await DianEvent.create({
      tenant_id: tenant.id,
      sale_id: sale.id,
      event_type: isTest ? 'SendTestSetAsync' : 'SendBillSync',
      document_type: 'Invoice',
      invoice_number: invoiceNumber,
      cufe,
      request_xml: signedXml,
      response_raw: dianResponse.raw,
      status: dianStatus,
      error_message: accepted ? null : buildRejectionMessage(dianResponse),
      is_test: isTest,
    });

    logger.info(`[DIAN] Factura ${invoiceNumber} — Status: ${dianStatus} | CUFE: ${cufe.substring(0, 16)}...`);

    // Factura en salud del consultorio (Fase 6): con la factura aceptada se
    // genera el RIPS y, si la empresa lo activa (o está en simulación), se
    // envía al MUV. No bloquea: lo que falle queda en la bandeja RIPS.
    // El RIPS lleva el número de la factura del pago moderador (SS-Recaudo):
    // si la que se aceptó es esa, se genera el RIPS de la factura de la EPS.
    if (accepted && health) {
      const ripsSaleId = health.recaudo ? health.recaudo.payer_sale_id : sale.id;
      if (ripsSaleId) {
        setImmediate(() => {
          require('../ophthalmic/muv.service').autoAfterInvoice(tenant.id, ripsSaleId, sale.created_by || null)
            .catch((e) => logger.warn(`[RIPS] ${invoiceNumber}: ${e.message}`));
        });
      }
    }

    // Envío del PDF+XML al comprador — obligatorio para todo documento
    // electrónico aceptado (Resolución 000042/2020). No bloquea la
    // respuesta al usuario: un problema de correo no debe hacer parecer que
    // la factura no se envió a la DIAN.
    // Simulación: sin correo al adquiriente (el documento no existe ante la DIAN).
    if (accepted && !isSimulation(tenant)) {
      setImmediate(async () => {
        try {
          const { Sale: SaleModel } = require('../../models');
          const freshSale = await SaleModel.findByPk(sale.id, {
            include: [{ model: require('../../models').SaleItem, as: 'items' }],
          });
          await require('./dianEmailService').sendElectronicInvoiceEmail(freshSale, tenant, signedXml);
        } catch (emailErr) {
          logger.error(`[DIAN] Error enviando correo de factura ${invoiceNumber}:`, emailErr.message);
        }
      });
    }

    return { sent: true, accepted, invoiceNumber, cufe, dianStatus, dianResponse };

  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    logger.error(`[DIAN] Error enviando factura ${sale.sale_number}:`, error);

    try {
      const { Sale, DianEvent } = require('../../models');
      await Sale.update({
        dian_status: 'rejected',
        dian_error_message: error.message,
      }, { where: { id: sale.id } });

      await DianEvent.create({
        tenant_id: tenant.id,
        sale_id: sale.id,
        event_type: 'SendBillSync',
        document_type: 'Invoice',
        status: 'error',
        error_message: error.message,
        is_test: (tenant.dian_config?.environment || 'test') !== 'production',
      });
    } catch (e2) {
      logger.error('[DIAN] Error guardando evento de error:', e2);
    }

    throw error;
  }
}

/* ──────────────────────────────────────────────────────────
 * checkInvoiceStatus – Re-consulta estado en DIAN
 * ────────────────────────────────────────────────────────── */
async function checkInvoiceStatus(sale, tenant) {
  tenant = withSimulation(tenant); // modo simulación: datos/certificado de demo (dianSimulation.js)
  const { Sale, DianEvent } = require('../../models');
  const dianCfg = extractDianConfig(tenant);
  const environment = dianCfg.environment || 'test';

  if (!sale.cufe) {
    throw new Error('Esta factura no tiene CUFE registrado.');
  }

  const result = await dianKit.getStatusByCufe(tenant, sale.cufe);

  const accepted = result.isValid || result.statusCode === '00';
  await Sale.update({
    dian_status: accepted ? 'accepted' : 'rejected',
    dian_response: result,
    dian_accepted_at: accepted ? new Date() : null,
    dian_error_message: accepted ? null : buildRejectionMessage(result),
  }, { where: { id: sale.id } });

  await DianEvent.create({
    tenant_id: tenant.id,
    sale_id: sale.id,
    event_type: 'GetStatus',
    document_type: 'Invoice',
    invoice_number: sale.dian_invoice_number,
    cufe: sale.cufe,
    response_raw: result.raw,
    status: accepted ? 'accepted' : 'rejected',
    error_message: accepted ? null : buildRejectionMessage(result),
    is_test: environment !== 'production',
  });

  return result;
}

/* ──────────────────────────────────────────────────────────
 * _sendNoteToDian — NC y ND
 * ────────────────────────────────────────────────────────── */
async function _sendNoteToDian(note, tenant, isDebit = false) {
  tenant = withSimulation(tenant); // modo simulación: datos/certificado de demo (dianSimulation.js)
  const { Sale, DianEvent } = require('../../models');
  const transaction = await sequelize.transaction();
  const docLabel = isDebit ? 'ND' : 'NC';
  const documentType = isDebit ? 'debit_note' : 'credit_note';

  try {
    const dianCfg = extractDianConfig(tenant);
    const isTest = dianCfg.environment !== 'production';

    // Resolver referencia a factura original
    const ref = await resolveNoteReference(note);

    // ID de la venta original para actualizar estado DIAN y registrar evento
    // Bug corregido: antes se priorizaba reference_sale_id (la factura
    // ORIGINAL referenciada) sobre note.id (la nota crédito/débito en sí),
    // así que cada envío de una nota terminaba pisando el dian_status/cufe/
    // dian_invoice_number de la FACTURA ORIGINAL con los datos de la nota —
    // incluso si la nota fallaba, la factura ya aceptada quedaba marcada
    // como rechazada con el error de la nota. note.id es siempre el registro
    // Sale propio de la nota (ver createAndSendCreditNote/voidSale.js).
    const saleId = note.id;

    // Mismo gate que en sendInvoiceToDian — antes de consumir consecutivo.
    assertCustomerDianReadiness(note);

    // Bug corregido: las notas crédito/débito requieren su PROPIA resolución
    // de numeración ante la DIAN (modalidad "Nota Crédito"/"Nota Débito"),
    // no la misma resolución de la factura — por eso se filtra por
    // document_type acá, y el número sale de un consecutivo real dentro del
    // rango autorizado de ESA resolución (antes se inventaba
    // "NC"+prefijo_factura+timestamp, que nunca iba a corresponder con
    // ninguna autorización real: exactamente los rechazos FAB05b/07b/08b/
    // 10b/11b/12b que reportaba la DIAN).
    const reusableNoteNumber = (note.dian_invoice_number && note.dian_status && note.dian_status !== 'accepted')
      ? note.dian_invoice_number
      : null;

    const noteBranchId = await resolveDocumentBranchId(note, tenant.id, transaction);
    const { invoiceNumber: noteNumber, resolution } = await getNextConsecutive(
      tenant.id, noteBranchId, isTest, transaction, reusableNoteNumber, documentType
    );

    if (saleId) {
      await Sale.update(
        { dian_status: 'sending', dian_invoice_number: noteNumber },
        { where: { id: saleId }, transaction }
      );
    }

    // Misma razón que en sendInvoiceToDian: no mantener la transacción (ni el
    // lock de la resolución) abierta mientras se habla con la DIAN.
    await transaction.commit();

    // Para NC/ND usamos dian-kit para generar XML firmado
    // OJO: usar parseDateCol (mediodía UTC), NO `new Date(resolution.valid_from)`
    // directo -- un DATEONLY tipo "2026-08-27" parseado así cae en medianoche
    // UTC, y con el server en una zona horaria negativa .getFullYear()/
    // getMonth()/getDate() (que usa formatDate() del SDK) muestran el día
    // ANTERIOR. La fecha de vigencia declarada en el XML quedaba corrida un
    // día, exactamente lo que reporta la DIAN como FAB07b/FAB08b. Ver el
    // mismo fix ya aplicado en dianKitAdapter.createInvoice().
    //
    // Las NC/ND no tienen resolución/vigencia DIAN real (a diferencia de la
    // factura) -- estos campos son opcionales en su resolución. El SDK
    // igual exige un authorizationNumber no vacío y fechas válidas para
    // pasar su propio schema, así que se usan valores internos sin
    // significado ante la DIAN (no los valida para este tipo de documento).
    const kit = dianKit.getKit(tenant);
    kit.config.numbering = {
      authorizationNumber: resolution.resolution_number || resolution.id,
      prefix: resolution.prefix,
      startNumber: Number(resolution.from_number),
      endNumber: Number(resolution.to_number),
      startDate: dianKit.parseDateCol(resolution.valid_from || '2000-01-01'),
      endDate: dianKit.parseDateCol(resolution.valid_to || '2100-01-01'),
      technicalKey: dianCfg.technical_key,
    };

    let items = note.items?.length ? collapseComboLinesForDian(note.items) : [{
      description: isDebit ? 'Cargo adicional' : 'Devolucion parcial',
      quantity: 1,
      unit_price: Number(note.total_amount || note.subtotal || 0),
      subtotal: Number(note.subtotal || note.total_amount || 0),
      tax_amount: Number(note.tax_amount || 0),
      tax_rate: 0,
      unit_code: 'EA',
    }];

    // Nota sobre factura AIU: líneas de Administración, Imprevistos y
    // Utilidad acreditadas (IVA solo en la Utilidad), igual que en la factura.
    if (note.aiu_enabled && note.items?.length) {
      const { aiuDianLines } = require('../sales/aiu.service');
      items = [...items, ...aiuDianLines(note)];
    }

    // Dirección y tipo de identificación reales del comprador — denormalizados
    // en la venta/nota igual que customer_address/customer_tax_id (ver
    // sales.controller.js, voidSale.js y dian.controller.js), en vez del
    // hardcodeo fijo a Bogotá/Cundinamarca y cédula ('13') que traía antes.
    // Mismo schemeID que tuvo la factura original, no uno asumido.
    const noteCityCode = note.customer_city_code || '11001';
    const noteAddress = {
      street: note.customer_address || 'Sin direccion',
      cityCode: noteCityCode,
      cityName: note.customer_city_name || 'Bogota',
      departmentCode: noteCityCode.substring(0, 2),
      departmentName: note.customer_department_name || 'Cundinamarca',
      countryCode: 'CO',
      countryName: 'Colombia',
    };
    const noteSchemeID = note.customer_document_type || '13';
    // Un espacio de más en el NIT (dato capturado en un formulario) corrompe
    // el CUFE/CUDE: la DIAN normaliza espacios al parsear el XML y el hash
    // que ellos recalculan deja de coincidir con el que enviamos (FAD06).
    const noteCustomerNit = (note.customer_tax_id || '').toString().trim() || '13832081';
    // DV real del NIT (schemeID 31), igual que la factura (dianKitAdapter
    // buildCounterparty). Antes iba '0' fijo y la DIAN rechazaba la nota con
    // CAK24 ("DV no corresponde al NIT informado") aunque la factura sí pasara.
    const noteCustomerDv = noteSchemeID === '31' ? String(dianKit.computeNitCheckDigit(noteCustomerNit)) : '0';

    const noteInput = {
      id: noteNumber,
      issueDate: new Date(),
      issueTime: new Date(),
      customer: {
        name: note.customer_name || 'Consumidor Final',
        identification: { number: noteCustomerNit, type: noteSchemeID, dv: noteCustomerDv },
        personType: '1',
        fiscalResponsibilities: ['R-99-PN'],
        taxInfo: {
          registrationName: note.customer_name || 'Consumidor Final',
          companyId: { number: noteCustomerNit, type: noteSchemeID, dv: noteCustomerDv },
          taxLevelCode: 'R-99-PN',
          taxScheme: { code: '01' },
          address: noteAddress,
        },
        address: noteAddress,
        ...(note.customer_email && { email: note.customer_email }),
      },
      billingReference: {
        id: ref.number,
        uuid: ref.cufe,
        // Mediodía UTC: dian-kit formatea con hora local, y medianoche UTC
        // en un servidor con hora de Colombia caería el día anterior.
        issueDate: new Date(`${String(ref.date).slice(0, 10)}T12:00:00Z`),
      },
      // NC de una factura agrupada: siempre es la anulación total del
      // documento (concepto 2), nunca una devolución parcial -- ver
      // remisionInvoicing.annulConsolidatedInvoice.
      discrepancyResponse: {
        referenceId: ref.number,
        responseCode: !isDebit && ref.isConsolidated ? '2' : '1',
        description: isDebit ? 'Intereses' : (ref.isConsolidated ? 'Anulacion de factura electronica' : 'Devolucion parcial'),
      },
      lines: dianKit.mapLines(items),
      taxTotals: dianKit.buildDocumentTaxTotals(items),
      // total_amount de la nota viene NETO del descuento global; el bruto
      // (TaxInclusiveAmount) lo recupera, y applyGlobalDiscount abajo pone
      // AllowanceTotalAmount y PayableAmount (= total_amount, de ahí el CUDE).
      legalMonetaryTotal: {
        lineExtensionAmount: Number(note.subtotal || 0),
        taxExclusiveAmount: Number(note.subtotal || 0),
        taxInclusiveAmount: Math.round((Number(note.total_amount || 0) + Number(note.global_discount_amount || 0)) * 100) / 100,
        allowanceTotalAmount: 0,
        chargeTotalAmount: 0,
        prepaidAmount: 0,
        payableAmount: Number(note.total_amount || 0),
      },
      // Misma forma de pago que la factura referenciada (contado/crédito y
      // vencimiento); si la factura no está en Pitbox, la de la propia nota.
      paymentMeans: ref.paymentMeans || dianPaymentMeans(note),
    };

    // Descuento global (solo NC): mismo AllowanceCharge de documento que la
    // factura -- ver dianKitAdapter.applyGlobalDiscount.
    const discountPatch = isDebit ? null : dianKit.applyGlobalDiscount(noteInput, note);
    const result = await dianKit.createDocumentWithItemCodes(kit, isDebit ? 'debit' : 'credit', noteInput, items, discountPatch);

    const dianResponse = await dianKit.sendToDian(tenant, {
      signedXml: result.signedXml,
      invoiceNumber: noteNumber,
      cufe: result.uuid,
    });

    const accepted = dianResponse.isValid || dianResponse.statusCode === '00';
    const dianStatus = accepted ? 'accepted' : 'rejected';

    if (saleId) {
      await Sale.update({
        dian_invoice_number: noteNumber,
        cufe: result.uuid,
        dian_status: dianStatus,
        dian_response: dianResponse,
        dian_sent_at: new Date(),
        dian_accepted_at: accepted ? new Date() : null,
        dian_error_message: accepted ? null : buildRejectionMessage(dianResponse),
      }, { where: { id: saleId } });
    }

    await DianEvent.create({
      tenant_id: tenant.id,
      sale_id: saleId || null,
      event_type: isTest ? 'SendTestSetAsync' : 'SendBillSync',
      document_type: isDebit ? 'DebitNote' : 'CreditNote',
      invoice_number: noteNumber,
      cufe: result.uuid,
      request_xml: result.signedXml,
      response_raw: dianResponse.raw,
      status: dianStatus,
      error_message: accepted ? null : buildRejectionMessage(dianResponse),
      is_test: isTest,
    });

    logger.info(`[DIAN ${docLabel}] ${noteNumber} → ${dianStatus} | CUDE: ${result.uuid?.substring(0, 16)}...`);

    // NC aceptada sobre una factura agrupada: la factura queda anulada y sus
    // remisiones vuelven a estar libres para facturar (solo efecto fiscal).
    if (accepted && !isDebit && ref.isConsolidated) {
      try {
        await require('../sales/remisionInvoicing.service').releaseAnnulledConsolidated(ref.saleId, noteNumber);
      } catch (releaseErr) {
        logger.error(`[DIAN ${docLabel}] ${noteNumber} aceptada, pero no se liberaron las remisiones de la factura ${ref.number}: ${releaseErr.message}`);
      }
    }

    // Mismo requisito de entrega al comprador que las facturas (ver
    // sendInvoiceToDian) — también aplica a notas crédito/débito.
    if (accepted && saleId && !isSimulation(tenant)) {
      setImmediate(async () => {
        try {
          const freshNote = await Sale.findByPk(saleId, {
            include: [{ model: require('../../models').SaleItem, as: 'items' }],
          });
          await require('./dianEmailService').sendElectronicInvoiceEmail(freshNote, tenant, result.signedXml);
        } catch (emailErr) {
          logger.error(`[DIAN ${docLabel}] Error enviando correo de ${noteNumber}:`, emailErr.message);
        }
      });
    }

    return { sent: true, accepted, noteNumber, cude: result.uuid, dianStatus, dianResponse };

  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    logger.error(`[DIAN ${docLabel}] Error:`, error.message);
    // Bug corregido: antes se priorizaba reference_sale_id (la factura
    // ORIGINAL referenciada) sobre note.id (la nota crédito/débito en sí),
    // así que cada envío de una nota terminaba pisando el dian_status/cufe/
    // dian_invoice_number de la FACTURA ORIGINAL con los datos de la nota —
    // incluso si la nota fallaba, la factura ya aceptada quedaba marcada
    // como rechazada con el error de la nota. note.id es siempre el registro
    // Sale propio de la nota (ver createAndSendCreditNote/voidSale.js).
    const saleId = note.id;
    if (saleId) {
      try {
        await Sale.update({ dian_status: 'rejected', dian_error_message: error.message }, { where: { id: saleId } });
        await DianEvent.create({
          tenant_id: tenant.id, sale_id: saleId,
          event_type: 'SendBillSync', document_type: isDebit ? 'DebitNote' : 'CreditNote',
          status: 'error', error_message: error.message,
          is_test: (tenant.dian_config?.environment || 'test') !== 'production',
        });
      } catch (_) { /* no bloquear */ }
    }
    throw error;
  }
}

async function resolveNoteReference(note) {
  const { Sale } = require('../../models');
  const { toDateOnly } = require('../sales/paymentTerms.service');

  // Factura de Pitbox: número, CUFE, fecha de emisión y forma de pago salen
  // de la propia factura. Va primero: anular una venta (voidSale) y las NC/ND
  // del módulo DIAN también mandan reference_invoice_* armados a mano, con
  // sale_date como fecha -- que en una factura convertida desde una remisión
  // es la fecha de la remisión, no la de emisión de la factura.
  const hasManualReference = Boolean(note.reference_invoice_number && note.reference_invoice_cufe);
  const ref = note.reference_sale_id ? await Sale.findByPk(note.reference_sale_id) : null;
  if (note.reference_sale_id && !(hasManualReference && !(ref?.dian_invoice_number && ref?.cufe))) {
    if (!ref) throw new Error(`No se encontró la factura referenciada (ID ${note.reference_sale_id}).`);
    if (!ref.dian_invoice_number || !ref.cufe) {
      throw new Error(`La factura referenciada (${ref.sale_number}) no ha sido enviada a la DIAN o no tiene CUFE.`);
    }
    // Fecha de EMISIÓN (envío a la DIAN), en hora de Colombia. Antes era
    // created_at en UTC: una venta creada después de las 7 p.m. quedaba con
    // el día siguiente.
    const issuedAt = ref.dian_sent_at || ref.dian_accepted_at || ref.created_at || new Date();
    return {
      number: ref.dian_invoice_number,
      cufe: ref.cufe,
      date: toDateOnly(issuedAt),
      // La nota hereda la forma de pago (contado/crédito) de su factura.
      paymentMeans: dianPaymentMeans(ref),
      saleId: ref.id,
      isConsolidated: Boolean(ref.is_consolidated_invoice),
    };
  }

  // Factura externa (no emitida desde Pitbox): datos manuales.
  if (hasManualReference) {
    return {
      number: note.reference_invoice_number,
      cufe: note.reference_invoice_cufe,
      date: toDateOnly(note.reference_invoice_date || new Date()),
    };
  }

  throw new Error('Nota crédito/débito requiere reference_invoice_number+cufe o reference_sale_id con una factura DIAN aceptada.');
}

async function sendCreditNoteToDian(sale, tenant) {
  return _sendNoteToDian(sale, tenant, false);
}

async function sendDebitNoteToDian(sale, tenant) {
  return _sendNoteToDian(sale, tenant, true);
}

/* ──────────────────────────────────────────────────────────
 * Documento Soporte DIAN (adquisiciones a no obligados a facturar) —
 * origen Purchase o Expense. Ver Documento-Soporte-Plan-v2.md.
 *
 * sendSupportDocumentToDian() es agnóstica al origen: recibe items/seller/
 * retentions ya armados y solo conoce `sourceType`/`sourceId` para saber en
 * qué columna de support_documents (purchase_id o expense_id) buscar/crear
 * el registro. sendSupportDocumentForPurchase/ForExpense son los wrappers
 * que arman ese payload desde cada modelo.
 * ────────────────────────────────────────────────────────── */
async function sendSupportDocumentToDian({ tenant, sourceType, sourceId, branchId, items, seller, retentions, userId }) {
  tenant = withSimulation(tenant); // modo simulación: datos/certificado de demo (dianSimulation.js)
  const { SupportDocument, DianEvent } = require('../../models');

  if (!['purchase', 'expense'].includes(sourceType)) {
    throw new Error(`sourceType inválido para Documento Soporte: "${sourceType}" (debe ser 'purchase' o 'expense')`);
  }
  if (!items || items.length === 0) {
    throw new Error('El Documento Soporte necesita al menos un ítem.');
  }

  const sourceColumn = sourceType === 'purchase' ? 'purchase_id' : 'expense_id';
  const transaction = await sequelize.transaction();

  try {
    const dianCfg = extractDianConfig(tenant);
    const isTest = dianCfg.environment !== 'production';

    let supportDocument = await SupportDocument.findOne({
      where: { tenant_id: tenant.id, [sourceColumn]: sourceId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (supportDocument && supportDocument.dian_status === 'accepted') {
      throw new Error('Este Documento Soporte ya fue aceptado por la DIAN — para corregirlo usa una Nota de Ajuste, no se puede volver a generar.');
    }

    // Reintento de un intento previo (rechazado o con error): se reutiliza
    // el mismo consecutivo en vez de tomar uno nuevo — mismo criterio que
    // sendInvoiceToDian con Sale.
    const reusableNumber = (supportDocument?.support_document_number && supportDocument.dian_status !== 'accepted')
      ? supportDocument.support_document_number
      : null;

    const { invoiceNumber: documentNumber, resolution } = await getNextConsecutive(
      tenant.id, branchId, isTest, transaction, reusableNumber, 'support_document'
    );

    // Fase 5 — se guarda el `seller` ya armado (mismo objeto que arma
    // dianKit.buildSellerFromSupplier/buildSellerFromAdHoc) junto con el
    // documento. Es lo único que permite generar una Nota de Ajuste después
    // cuando el origen es un Expense con vendedor ad-hoc (sin Supplier real
    // vinculado) — ver createSupportDocumentAdjustment en el controller.
    if (!supportDocument) {
      supportDocument = await SupportDocument.create({
        tenant_id: tenant.id,
        branch_id: branchId,
        source_type: sourceType,
        [sourceColumn]: sourceId,
        support_document_number: documentNumber,
        dian_status: 'sending',
        seller_snapshot: seller || null,
        created_by: userId || null,
      }, { transaction });
    } else {
      await supportDocument.update({
        support_document_number: documentNumber,
        dian_status: 'sending',
        seller_snapshot: seller || supportDocument.seller_snapshot,
      }, { transaction });
    }

    // Misma razón que en sendInvoiceToDian: no mantener la transacción (ni el
    // lock de la resolución) abierta mientras se habla con la DIAN.
    await transaction.commit();

    const { signedXml, cufe } = await dianKit.createSupportDocument(tenant, {
      documentNumber,
      items,
      resolution,
      seller,
      retentions,
    });

    const dianResponse = await dianKit.sendToDian(tenant, {
      signedXml,
      invoiceNumber: documentNumber,
      cufe,
    });

    const accepted = dianResponse.isValid || dianResponse.statusCode === '00';
    const dianStatus = accepted ? 'accepted' : 'rejected';

    await supportDocument.update({
      support_document_number: documentNumber,
      cuds: cufe,
      dian_status: dianStatus,
      dian_response: dianResponse,
      dian_sent_at: new Date(),
      dian_accepted_at: accepted ? new Date() : null,
      dian_error_message: accepted ? null : buildRejectionMessage(dianResponse),
    });

    await DianEvent.create({
      tenant_id: tenant.id,
      support_document_id: supportDocument.id,
      purchase_id: sourceType === 'purchase' ? sourceId : null,
      event_type: isTest ? 'SendTestSetAsync' : 'SendBillSync',
      document_type: 'SupportDocument',
      invoice_number: documentNumber,
      cufe,
      request_xml: signedXml,
      response_raw: dianResponse.raw,
      status: dianStatus,
      error_message: accepted ? null : buildRejectionMessage(dianResponse),
      is_test: isTest,
    });

    logger.info(`[DIAN] Documento Soporte ${documentNumber} (${sourceType} ${sourceId}) — Status: ${dianStatus} | CUDS: ${cufe?.substring(0, 16)}...`);

    return { sent: true, accepted, documentNumber, cuds: cufe, dianStatus, dianResponse, supportDocumentId: supportDocument.id };

  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    logger.error(`[DIAN] Error enviando Documento Soporte (${sourceType} ${sourceId}):`, error);

    try {
      const existing = await SupportDocument.findOne({ where: { tenant_id: tenant.id, [sourceColumn]: sourceId } });
      if (existing) {
        await existing.update({ dian_status: 'rejected', dian_error_message: error.message });
        await DianEvent.create({
          tenant_id: tenant.id,
          support_document_id: existing.id,
          purchase_id: sourceType === 'purchase' ? sourceId : null,
          event_type: 'SendBillSync',
          document_type: 'SupportDocument',
          status: 'error',
          error_message: error.message,
          is_test: (tenant.dian_config?.environment || 'test') !== 'production',
        });
      }
    } catch (e2) {
      logger.error('[DIAN] Error guardando evento de error de Documento Soporte:', e2);
    }

    throw error;
  }
}

async function sendSupportDocumentForPurchase(purchaseId, tenant, userId) {
  const { Purchase, PurchaseItem, Supplier } = require('../../models');
  const { assertReadiness } = require('./supplierDianReadiness');

  const purchase = await Purchase.findByPk(purchaseId, {
    include: [
      { model: PurchaseItem, as: 'items' },
      { model: Supplier, as: 'supplier' },
    ],
  });
  if (!purchase) throw new Error('Compra no encontrada.');
  if (!purchase.requires_support_document) {
    throw new Error('Esta compra no está marcada para generar Documento Soporte (activa "Requiere Documento Soporte" en la compra).');
  }
  if (!purchase.supplier) {
    throw new Error('Esta compra no tiene proveedor asociado.');
  }
  assertReadiness(purchase.supplier);

  const items = (purchase.items || []).map(it => ({
    id: it.id,
    quantity: Number(it.quantity || 1),
    unit_code: 'EA',
    description: it.description || it.product_name || 'Item',
    unit_price: Number(it.unit_price || 0),
    subtotal: Number(it.subtotal || 0),
    tax_amount: Number(it.tax_amount || 0),
    tax_rate: Number(it.tax_rate || 0),
  }));

  return sendSupportDocumentToDian({
    tenant,
    sourceType: 'purchase',
    sourceId: purchase.id,
    branchId: purchase.branch_id,
    items,
    seller: dianKit.buildSellerFromSupplier(purchase.supplier),
    retentions: {
      retefuente_rate: purchase.retefuente_rate, retefuente_amount: purchase.retefuente_amount,
      reteiva_rate: purchase.reteiva_rate, reteiva_amount: purchase.reteiva_amount,
      reteica_rate: purchase.reteica_rate, reteica_amount: purchase.reteica_amount,
    },
    userId,
  });
}

/**
 * @param {string} expenseId
 * @param {object} tenant
 * @param {string} userId
 * @param {object} [adHocSeller] - Datos del vendedor capturados a mano
 *   cuando el gasto no tiene supplier_id (decisión del usuario: se permite
 *   capturar sin crear la ficha). Mismo shape que requiere
 *   supplierDianReadiness (tax_id, person_type, city_code, ...) — se valida
 *   en el controller antes de llegar acá y de nuevo acá por seguridad.
 */
async function sendSupportDocumentForExpense(expenseId, tenant, userId, adHocSeller) {
  const { Expense, Supplier } = require('../../models');
  const { assertReadiness } = require('./supplierDianReadiness');

  const expense = await Expense.findByPk(expenseId, {
    include: [{ model: Supplier, as: 'supplier' }],
  });
  if (!expense) throw new Error('Gasto no encontrado.');
  if (!expense.requires_support_document) {
    throw new Error('Este gasto no está marcado para generar Documento Soporte (activa "Requiere Documento Soporte" en el gasto).');
  }

  let seller;
  if (expense.supplier) {
    assertReadiness(expense.supplier);
    seller = dianKit.buildSellerFromSupplier(expense.supplier);
  } else if (adHocSeller) {
    assertReadiness(adHocSeller);
    seller = dianKit.buildSellerFromAdHoc(adHocSeller);
  } else {
    throw new Error('Este gasto no tiene proveedor asociado — captura los datos del vendedor o crea el proveedor primero.');
  }

  const items = [{
    id: '1',
    quantity: 1,
    unit_code: 'EA',
    description: expense.description || expense.category || 'Gasto',
    unit_price: Number(expense.subtotal || 0),
    subtotal: Number(expense.subtotal || 0),
    tax_amount: Number(expense.tax_amount || 0),
    tax_rate: Number(expense.tax_rate || 0),
    // Excluido: sin TaxTotal de IVA (ver dianKitAdapter.buildTaxTotalsForLine).
    iva_status: expense.iva_status || undefined,
  }];

  return sendSupportDocumentToDian({
    tenant,
    sourceType: 'expense',
    sourceId: expense.id,
    branchId: expense.branch_id,
    items,
    seller,
    retentions: {
      retefuente_rate: expense.retefuente_rate, retefuente_amount: expense.retefuente_amount,
      reteiva_rate: expense.reteiva_rate, reteiva_amount: expense.reteiva_amount,
      reteica_rate: expense.reteica_rate, reteica_amount: expense.reteica_amount,
    },
    userId,
  });
}

/* ──────────────────────────────────────────────────────────
 * checkSupportDocumentStatus – Re-consulta estado en DIAN, mismo criterio
 * que checkInvoiceStatus pero sobre support_documents.
 * ────────────────────────────────────────────────────────── */
async function checkSupportDocumentStatus(sourceType, sourceId, tenant) {
  tenant = withSimulation(tenant); // modo simulación: datos/certificado de demo (dianSimulation.js)
  const { SupportDocument, DianEvent } = require('../../models');
  const sourceColumn = sourceType === 'purchase' ? 'purchase_id' : 'expense_id';

  const supportDocument = await SupportDocument.findOne({
    where: { tenant_id: tenant.id, [sourceColumn]: sourceId },
  });
  if (!supportDocument) throw new Error('No se ha generado un Documento Soporte para este registro.');
  if (!supportDocument.cuds) throw new Error('Este Documento Soporte no tiene CUDS registrado.');

  const result = await dianKit.getStatusByCufe(tenant, supportDocument.cuds);

  const accepted = result.isValid || result.statusCode === '00';
  await supportDocument.update({
    dian_status: accepted ? 'accepted' : 'rejected',
    dian_response: result,
    dian_accepted_at: accepted ? new Date() : null,
    dian_error_message: accepted ? null : buildRejectionMessage(result),
  });

  await DianEvent.create({
    tenant_id: tenant.id,
    support_document_id: supportDocument.id,
    purchase_id: sourceType === 'purchase' ? sourceId : null,
    event_type: 'GetStatus',
    document_type: 'SupportDocument',
    invoice_number: supportDocument.support_document_number,
    cufe: supportDocument.cuds,
    response_raw: result.raw,
    status: accepted ? 'accepted' : 'rejected',
    is_test: (tenant.dian_config?.environment || 'test') !== 'production',
  });

  return supportDocument;
}

/* ──────────────────────────────────────────────────────────
 * sendSupportDocumentAdjustmentToDian – Firma y envía la Nota de Ajuste
 * (tipo 95) de un Documento Soporte ya aceptado. Mismo reparto de
 * responsabilidades que createAndSendCreditNote/DebitNote (Sale): el
 * controller ya creó la fila SupportDocumentAdjustment con
 * items/subtotal/tax_amount/total_amount calculados y la dejó en
 * dian_status='pending' dentro de su propia transacción — esta función solo
 * se encarga de la numeración + firma + envío + actualización del registro,
 * igual que _sendNoteToDian hace para Sale.
 *
 * @param {object} adjustment - instancia SupportDocumentAdjustment (con id,
 *   adjustment_type, reason, items, subtotal, tax_amount, total_amount)
 * @param {object} supportDocument - instancia SupportDocument original (con
 *   branch_id, support_document_number, cuds, dian_accepted_at)
 * @param {object} seller - construido con dianKit.buildSellerFromSupplier()
 *   a partir del mismo proveedor del Documento Soporte original.
 * ────────────────────────────────────────────────────────── */
async function sendSupportDocumentAdjustmentToDian(adjustment, supportDocument, seller, tenant, retentions) {
  tenant = withSimulation(tenant); // modo simulación: datos/certificado de demo (dianSimulation.js)
  const { SupportDocumentAdjustment, DianEvent } = require('../../models');
  const transaction = await sequelize.transaction();

  try {
    const dianCfg = extractDianConfig(tenant);
    const isTest = dianCfg.environment !== 'production';

    if (!supportDocument.cuds || supportDocument.dian_status !== 'accepted') {
      throw new Error('El Documento Soporte original debe estar aceptado por la DIAN (con CUDS) antes de generar una Nota de Ajuste.');
    }

    const reusableNumber = (adjustment.adjustment_number && adjustment.dian_status !== 'accepted')
      ? adjustment.adjustment_number
      : null;

    const { invoiceNumber: documentNumber, resolution } = await getNextConsecutive(
      tenant.id, supportDocument.branch_id, isTest, transaction, reusableNumber, 'support_document_adjustment'
    );

    await adjustment.update({ adjustment_number: documentNumber, dian_status: 'sending' }, { transaction });

    // Misma razón que en sendInvoiceToDian: no mantener la transacción (ni el
    // lock de la resolución) abierta mientras se habla con la DIAN.
    await transaction.commit();

    const items = adjustment.items?.length ? adjustment.items : [{
      id: '1',
      quantity: 1,
      unit_code: 'EA',
      description: adjustment.reason || 'Ajuste al Documento Soporte',
      unit_price: Number(adjustment.subtotal || 0),
      subtotal: Number(adjustment.subtotal || 0),
      tax_amount: Number(adjustment.tax_amount || 0),
      tax_rate: 0,
    }];

    const { signedXml, cufe } = await dianKit.createSupportDocumentAdjustment(tenant, {
      documentNumber,
      items,
      resolution,
      seller,
      retentions,
      adjustmentType: adjustment.adjustment_type,
      reason: adjustment.reason,
      original: {
        number: supportDocument.support_document_number,
        cuds: supportDocument.cuds,
        issueDate: supportDocument.dian_accepted_at || supportDocument.created_at,
      },
    });

    const dianResponse = await dianKit.sendToDian(tenant, {
      signedXml,
      invoiceNumber: documentNumber,
      cufe,
    });

    const accepted = dianResponse.isValid || dianResponse.statusCode === '00';
    const dianStatus = accepted ? 'accepted' : 'rejected';

    await adjustment.update({
      adjustment_number: documentNumber,
      cuds: cufe,
      dian_status: dianStatus,
      dian_response: dianResponse,
      dian_sent_at: new Date(),
      dian_accepted_at: accepted ? new Date() : null,
      dian_error_message: accepted ? null : buildRejectionMessage(dianResponse),
    });

    await DianEvent.create({
      tenant_id: tenant.id,
      support_document_id: supportDocument.id,
      purchase_id: supportDocument.source_type === 'purchase' ? supportDocument.purchase_id : null,
      event_type: isTest ? 'SendTestSetAsync' : 'SendBillSync',
      document_type: 'SupportDocumentAdjustment',
      invoice_number: documentNumber,
      cufe,
      request_xml: signedXml,
      response_raw: dianResponse.raw,
      status: dianStatus,
      error_message: accepted ? null : buildRejectionMessage(dianResponse),
      is_test: isTest,
    });

    logger.info(`[DIAN] Nota de Ajuste ${documentNumber} (Documento Soporte ${supportDocument.id}) — Status: ${dianStatus} | CUDS: ${cufe?.substring(0, 16)}...`);

    return { sent: true, accepted, documentNumber, cuds: cufe, dianStatus, dianResponse, adjustmentId: adjustment.id };

  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    logger.error(`[DIAN] Error enviando Nota de Ajuste (SupportDocumentAdjustment ${adjustment.id}):`, error);
    try {
      await SupportDocumentAdjustment.update(
        { dian_status: 'rejected', dian_error_message: error.message },
        { where: { id: adjustment.id } }
      );
    } catch (e2) {
      logger.error('[DIAN] Error guardando estado de error de la Nota de Ajuste:', e2);
    }
    throw error;
  }
}

module.exports = {
  resolveDocumentBranchId,
  sendInvoiceToDian,
  refreshCustomerSnapshot,
  checkInvoiceStatus,
  getNextConsecutive,
  extractDianConfig,
  sendCreditNoteToDian,
  sendDebitNoteToDian,
  resolveNoteReference,
  sendSupportDocumentToDian,
  sendSupportDocumentForPurchase,
  sendSupportDocumentForExpense,
  checkSupportDocumentStatus,
  sendSupportDocumentAdjustmentToDian,
};
