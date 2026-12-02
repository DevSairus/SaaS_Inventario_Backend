// Consultorio, Fase 6: factura en salud (extensión y pagos), RIPS JSON y respuesta del MUV.
jest.mock('../config/database', () => ({ sequelize: { transaction: jest.fn(), query: jest.fn(), define: jest.fn(() => ({ belongsTo: jest.fn(), hasMany: jest.fn(), hasOne: jest.fn() })) } }));
jest.mock('../services/dian/dianSimulation', () => ({ withSimulation: (t) => t, isSimulation: () => false }));

const hb = require('../data/ophthalmic/healthBilling');
const health = require('../services/ophthalmic/healthInvoice.service');
const rips = require('../services/ophthalmic/rips.service');
const { normalizeResult } = require('../services/ophthalmic/muv.service');

const settings = { health_billing_enabled: true, reps_code: '050010123401' };

describe('factura en salud: datos del cobro', () => {
  test('particular: cobertura 15, evento, sin contrato 07, usuario 12', () => {
    const s = health.snapshotFor({ settings, billedTo: 'patient', userType: '01', concept: '05', copayAmount: 0, serviceDate: '2026-12-01' });
    expect(s).toMatchObject({ coverage: '15', payment_modality: '04', no_contract_reason: '07', user_type: '12', operation: 'SS-CUFE', cucon: null });
  });
  test('EPS con contrato: CUCON, modalidad y cobertura del contrato; copago', () => {
    const contract = { id: 'c1', cucon: 'a'.repeat(64), payment_modality: '04', coverage: '16' };
    const s = health.snapshotFor({ settings, billedTo: 'payer', contract, userType: '01', concept: '01', copayAmount: 4500, serviceDate: '2026-12-01' });
    expect(s).toMatchObject({ cucon: 'a'.repeat(64), coverage: '16', no_contract_reason: null, concept: '01', copay_amount: 4500 });
  });
  test('combinación inválida (tabla coberturaPlan) y falta de contrato', () => {
    const contract = { id: 'c1', cucon: null, payment_modality: '04', coverage: '16' };
    expect(() => health.snapshotFor({ settings, billedTo: 'payer', contract, userType: '04', concept: '05', copayAmount: 0 })).toThrow(/tipo de usuario 04/);
    expect(() => health.snapshotFor({ settings, billedTo: 'payer', contract: null, body: {}, userType: '01', concept: '05' })).toThrow(/contrato/);
    expect(() => health.snapshotFor({ settings: { ...settings, reps_code: '123' }, billedTo: 'patient', concept: '05' })).toThrow(/REPS/);
  });
  test('sin facturación en salud en la sede: factura normal', () => {
    expect(health.snapshotFor({ settings: { health_billing_enabled: false }, billedTo: 'patient' })).toBeNull();
  });
});

describe('factura en salud: parche del XML', () => {
  const xml = '<Invoice><ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent><sts:DianExtensions/></ext:ExtensionContent></ext:UBLExtension>'
    + '<ext:UBLExtension><ext:ExtensionContent><!--FIRMA--></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>'
    + '<cbc:CustomizationID>10</cbc:CustomizationID><cac:PaymentMeans/><cac:TaxTotal/><cac:LegalMonetaryTotal/></Invoice>';
  const snapshot = health.snapshotFor({ settings, billedTo: 'patient', concept: '05', serviceDate: '2026-12-01' });
  const out = health.patchXml(xml, { snapshot, prepaid: health.prepaidPayments(snapshot, '2026-12-01') });

  test('tipo de operación SS-CUFE y extensión de salud como UBLExtension[2], antes de la firma', () => {
    expect(out).toContain('<cbc:CustomizationID>SS-CUFE</cbc:CustomizationID>');
    const iDian = out.indexOf('DianExtensions');
    const iSalud = out.indexOf('Sector Salud');
    const iFirma = out.indexOf('<!--FIRMA-->');
    expect(iDian).toBeLessThan(iSalud);
    expect(iSalud).toBeLessThan(iFirma);
  });
  test('campos de la extensión (prestador a 10 dígitos, modalidad, cobertura, sin contrato)', () => {
    expect(out).toContain('<Name>CODIGO_PRESTADOR</Name><Value>0500101234</Value>');
    expect(out).toContain('schemeID="04" schemeName="salud_modalidad_pago.gc"');
    expect(out).toContain('schemeID="15" schemeName="salud_cobertura.gc">Particular');
    expect(out).toContain('schemeID="07" schemeName="salud_facturaSinContrato.gc">ATENCIÓN A PACIENTES PARTICULARES');
    expect(out).not.toMatch(/COPAGO|CUOTA_MODERADORA/);
  });
  test('PrepaidPayment antes de los totales (05 en cero para particular)', () => {
    expect(out.indexOf('<cac:PrepaidPayment>')).toBeLessThan(out.indexOf('<cac:TaxTotal/>'));
    expect(out).toContain('<cbc:ID schemeID="05">1</cbc:ID><cbc:PaidAmount currencyID="COP">0.00</cbc:PaidAmount>');
  });
  test('copago: un PrepaidPayment por el valor', () => {
    const s = { ...snapshot, concept: '01', copay_amount: 4500 };
    expect(health.prepaidPayments(s, '2026-12-01')).toEqual([{ concept: '01', amount: 4500, date: '2026-12-01' }]);
  });
});

describe('RIPS JSON', () => {
  const ctx = {
    tenant: { tax_id: '901234567-8', dian_config: { nit: '901234567' } },
    sale: { dian_invoice_number: 'SIMF20', dian_status: 'accepted', total_amount: '60000.00' },
    charge: {
      tariff_amount: '60000.00', created_at: new Date('2026-12-01T15:00:00Z'),
      health_snapshot: health.snapshotFor({ settings, billedTo: 'patient', concept: '05', serviceDate: '2026-12-01' }),
    },
    patient: { document_type: 'CC', document_number: '9990001113', birth_date: '1990-01-01', sex: 'M', residence_country: 'CO', origin_country: 'CO', residence_city_code: '05001', residence_zone: '02' },
    encounter: { started_at: new Date('2026-12-01T14:30:00Z') },
    record: { rips: { cups_code: '890207', purpose_code: '15', cause_code: '38', diagnosis_type: '01', diagnoses: [{ code: 'H521' }, { code: 'H52' }] } },
    professional: { document_type: 'CC', document_number: '1234567' },
  };
  const json = rips.buildJson(ctx);
  const c = json.usuarios[0].servicios.consultas[0];

  test('raíz y usuario: NIT sin DV, sexo RIPS (M de mujer → F), país numérico', () => {
    expect(json).toMatchObject({ numDocumentoIdObligado: '901234567', numFactura: 'SIMF20', tipoNota: null, numNota: null });
    expect(json.usuarios[0]).toMatchObject({ codSexo: 'F', codPaisResidencia: '170', codPaisOrigen: '170', tipoUsuario: '12', incapacidad: 'NO', consecutivo: 1, registroSIRAS: null });
  });
  test('consulta: hora local, servicio 337 numérico, CIE-10 a 4 caracteres, CIE11 en null', () => {
    expect(c.fechaInicioAtencion).toBe('2026-12-01 09:30');
    expect(c.codServicio).toBe(337);
    expect(c.codDiagnosticoPrincipal).toBe('H521');
    expect(c.codDiagnosticoRelacionado1).toBe('H52X');
    expect(c.codDiagnosticoPrincipalCIE11).toBeNull();
    expect(c).toMatchObject({ vrServicio: 60000, conceptoRecaudo: '05', valorPagoModerador: 0, numFEVPagoModerador: null, codigoVIDA: null });
  });
  test('validación local: limpio, y errores cuando faltan datos', () => {
    expect(rips.validate(json, ctx).filter((e) => e.level === 'error')).toEqual([]);
    const bad = rips.buildJson({ ...ctx, record: { rips: { cups_code: null, purpose_code: '14', diagnoses: [] } }, patient: { ...ctx.patient, residence_city_code: null } });
    const paths = rips.validate(bad, ctx).filter((e) => e.level === 'error').map((e) => e.path.split('.').pop());
    expect(paths).toEqual(expect.arrayContaining(['codConsulta', 'finalidadTecnologiaSalud', 'codDiagnosticoPrincipal', 'codMunicipioResidencia']));
  });
  test('total del RIPS contra la factura', () => {
    const e = rips.validate(json, { ...ctx, sale: { ...ctx.sale, total_amount: '70000' } });
    expect(e.some((x) => /no cuadra/.test(x.message))).toBe(true);
  });
});

describe('respuesta del MUV', () => {
  const cuv = 'a'.repeat(96);
  test('PascalCase aceptado con notificación', () => {
    const r = normalizeResult({ ResultState: true, CodigoUnicoValidacion: cuv, ResultadosValidacion: [{ Clase: 'NOTIFICACION', Codigo: 'DND129', Descripcion: 'x' }] });
    expect(r).toMatchObject({ ok: true, cuv });
  });
  test('camelCase rechazado', () => {
    const r = normalizeResult({ resultState: false, codigoUnicoValidacion: 'Rechazado', resultadosValidacion: [{ clase: 'RECHAZADO', codigo: 'RVC019', pathFuente: 'usuarios[0]' }] });
    expect(r.ok).toBe(false);
    expect(r.cuv).toBeNull();
    expect(r.results[0]).toMatchObject({ clase: 'RECHAZADO', codigo: 'RVC019', path: 'usuarios[0]' });
  });
});

describe('catálogos', () => {
  test('servicio de optometría 337 y CUPS de oftalmología verificados', () => {
    expect(hb.CONSULT_CUPS.find((x) => x.code === '890207').service).toBe(337);
    expect(hb.codes(hb.CONSULT_CUPS)).toEqual(expect.arrayContaining(['890276', '890376']));
    expect(hb.codes(hb.CONSULT_CUPS)).not.toContain('890205');
  });
});

describe('cliente del MUV contra un servidor de prueba (forma del manual v4.3)', () => {
  const http = require('http');
  const { encryptToken } = require('../utils/metaTokenCrypto');
  const muv = require('../services/ophthalmic/muv.service');
  let server;
  let base;
  const seen = [];
  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/Auth/LoginSISPRO') {
          const ok = JSON.parse(body).clave === 'buena';
          res.end(JSON.stringify(ok ? { token: 'tok123', login: true, registrado: true, errors: null } : { token: null, login: false, errors: ['Usuario o clave inválidos'] }));
        } else {
          res.end(JSON.stringify({ ResultState: true, CodigoUnicoValidacion: 'f'.repeat(96), ResultadosValidacion: [] }));
        }
      });
    });
    await new Promise((r) => server.listen(0, r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server.close());

  test('login con usuario de SISPRO y NIT; clave mala da el error de SISPRO', async () => {
    const cfg = { muv_base_url: base, sispro_document_type: 'CC', sispro_document_number: '1234567', sispro_password_enc: encryptToken('buena') };
    await expect(muv.login(cfg, '901234567')).resolves.toBe('tok123');
    expect(seen[0].body).toEqual({ persona: { identificacion: { tipo: 'CC', numero: '1234567' } }, clave: 'buena', nit: '901234567' });
    await expect(muv.login({ ...cfg, sispro_password_enc: encryptToken('mala') }, '901234567')).rejects.toThrow(/Usuario o clave inválidos/);
  });
  test('envío con Bearer y lectura del CUV', async () => {
    const r = await muv.postJson(base, muv.ENDPOINTS.factura, { rips: { numFactura: 'X1' }, xmlFevFile: 'PHg+' }, 'tok123');
    const last = seen[seen.length - 1];
    expect(last.url).toBe('/api/PaquetesFevRips/CargarFevRips');
    expect(last.auth).toBe('Bearer tok123');
    expect(muv.normalizeResult(r.json)).toMatchObject({ ok: true, cuv: 'f'.repeat(96) });
  });
});
