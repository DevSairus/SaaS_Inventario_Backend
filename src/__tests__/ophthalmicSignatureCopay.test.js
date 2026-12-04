// Decisiones del 2026-12-03: firma digital de la historia clínica con el
// certificado de FE de la empresa y pago moderador como SS-Recaudo.
const { generateTestP12 } = require('@dian-kit/core');

const mockTenant = { dian_config: {} };
jest.mock('../models', () => ({ Tenant: { findByPk: jest.fn(async () => mockTenant) } }));

const sig = require('../services/ophthalmic/digitalSignature.service');
const { patchRecaudoXml } = require('../services/ophthalmic/healthInvoice.service');

describe('firma digital con el certificado de facturación electrónica', () => {
  const p12 = generateTestP12('clave');
  const p12b64 = Buffer.isBuffer(p12) ? p12.toString('base64') : Buffer.from(p12.p12 || p12.buffer || p12).toString('base64');

  test('sin certificado: la versión queda sin firma digital', async () => {
    mockTenant.dian_config = {};
    expect(await sig.signHash('t-none', 'a'.repeat(64))).toEqual({ digital_signature: null, signature_certificate: null });
  });

  test('firma y verifica la huella; una huella alterada no verifica', async () => {
    mockTenant.dian_config = { certificate_p12_base64: p12b64, certificate_password: 'clave' };
    const hash = 'b'.repeat(64);
    const out = await sig.signHash('t-ok', hash);
    expect(out.digital_signature).toBeTruthy();
    expect(out.signature_certificate).toMatchObject({ algorithm: 'RSA-SHA256', subject: 'DIAN-KIT Test Certificate' });
    expect(sig.verifyHash(hash, out.digital_signature, out.signature_certificate)).toBe(true);
    expect(sig.verifyHash('c'.repeat(64), out.digital_signature, out.signature_certificate)).toBe(false);
    const s = sig.summary({ content_hash: hash, ...out });
    expect(s).toMatchObject({ signed: true, valid: true, subject: 'DIAN-KIT Test Certificate' });
    expect(s.certificate_pem).toBeUndefined();
    expect(sig.summary({ content_hash: hash, ...out }, false).valid).toBe(false); // contenido alterado
  });

  test('certificado vencido o clave errada: no firma (409)', async () => {
    mockTenant.dian_config = { certificate_p12_base64: p12b64, certificate_password: 'clave' };
    await expect(sig.signHash('t-ok', 'd'.repeat(64), new Date('2001-01-01'))).rejects.toMatchObject({ status: 409 });
    mockTenant.dian_config = { certificate_p12_base64: p12b64, certificate_password: 'otra' };
    await expect(sig.signHash('t-bad', 'd'.repeat(64))).rejects.toMatchObject({ status: 409 });
  });
});

describe('factura del pago moderador (SS-Recaudo)', () => {
  test('tipo de operación y la EPS como mandante en cada ítem', () => {
    const xml = '<Invoice><cbc:CustomizationID>10</cbc:CustomizationID><cac:InvoiceLine><cac:Item><cbc:Description>Copago</cbc:Description></cac:Item></cac:InvoiceLine></Invoice>';
    const out = patchRecaudoXml(xml, { mandante_nit: '800088702' });
    expect(out).toMatch(/<cbc:CustomizationID>SS-Recaudo<\/cbc:CustomizationID>/);
    expect(out).toMatch(/<cbc:Description>Copago<\/cbc:Description><cac:InformationContentProviderParty><cac:PowerOfAttorney><cac:AgentParty><cac:PartyIdentification><cbc:ID [^>]*schemeName="31">800088702<\/cbc:ID>/);
    expect(out).toMatch(/schemeID="2"/); // DV del NIT 800088702
  });
});
