// backend/src/services/ophthalmic/digitalSignature.service.js
// Firma digital de la historia clínica y de la fórmula con el certificado de
// facturación electrónica de la empresa (decisión del 2026-12-03).
//
// Qué se firma: la huella SHA-256 (content_hash) de cada versión firmada. Esa
// huella ya amarra todo el contenido (paciente, versión, plantilla, datos,
// RIPS, profesional, fecha y la huella de la versión anterior), así que
// firmarla equivale a firmar el documento. Algoritmo RSA-SHA256 con la clave
// privada del .p12 de la empresa; se guarda el certificado público para
// verificarla después sin depender del .p12.
//
// Reglas:
// - Certificado configurado y vigente → la versión sale firmada.
// - Certificado configurado pero inválido o vencido → no se firma la versión
//   (error claro): hay que renovarlo, igual que para facturar.
// - Sin certificado (p. ej. empresa en simulación) → la versión queda sin firma
//   digital; la pantalla lo muestra.
const crypto = require('crypto');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const cache = new Map(); // tenantId → { key, signer }

const configured = (cfg) => Boolean(cfg?.certificate_p12_base64 && cfg.certificate_p12_base64 !== '[CONFIGURADO]' && cfg.certificate_password);

function describe(cert) {
  const attr = (entity, short) => entity.getField(short)?.value || null;
  const der = require('node-forge').asn1.toDer(require('node-forge').pki.certificateToAsn1(cert)).getBytes();
  return {
    subject: attr(cert.subject, 'CN'),
    organization: attr(cert.subject, 'O'),
    serial_number: cert.serialNumber,
    issuer: attr(cert.issuer, 'CN') || attr(cert.issuer, 'O'),
    valid_from: cert.validity.notBefore.toISOString(),
    valid_to: cert.validity.notAfter.toISOString(),
    fingerprint_sha256: crypto.createHash('sha256').update(Buffer.from(der, 'binary')).digest('hex'),
  };
}

/** Firmante de la empresa (o null si no tiene certificado). Lanza si el .p12 no sirve. */
async function signerFor(tenantId) {
  const { Tenant } = require('../../models');
  const tenant = await Tenant.findByPk(tenantId, { attributes: ['id', 'dian_config'] });
  const cfg = tenant?.dian_config || {};
  if (!configured(cfg)) return null;
  const key = crypto.createHash('sha256').update(String(cfg.certificate_p12_base64)).update(String(cfg.certificate_password)).digest('hex');
  const hit = cache.get(tenantId);
  if (hit && hit.key === key) return hit.signer;

  const forge = require('node-forge');
  let privateKeyPem;
  let certificatePem;
  let cert;
  try {
    const { loadP12 } = require('@dian-kit/core');
    const loaded = loadP12(Buffer.from(cfg.certificate_p12_base64, 'base64'), cfg.certificate_password);
    privateKeyPem = loaded.privateKeyPem;
    certificatePem = loaded.certificatePem;
    cert = forge.pki.certificateFromPem(certificatePem);
  } catch (e) {
    throw httpError(409, `No se pudo leer el certificado digital de la empresa para firmar la historia clínica: ${e.message}`);
  }
  const signer = { privateKeyPem, certificatePem, info: describe(cert), notBefore: cert.validity.notBefore, notAfter: cert.validity.notAfter };
  cache.set(tenantId, { key, signer });
  return signer;
}

/**
 * Firma una huella. Devuelve { digital_signature, signature_certificate } o
 * { digital_signature: null, signature_certificate: null } sin certificado.
 */
async function signHash(tenantId, contentHash, at = new Date()) {
  const signer = await signerFor(tenantId);
  if (!signer) return { digital_signature: null, signature_certificate: null };
  if (at < signer.notBefore || at > signer.notAfter) {
    throw httpError(409, `El certificado digital de la empresa no está vigente (válido del ${signer.notBefore.toISOString().slice(0, 10)} al ${signer.notAfter.toISOString().slice(0, 10)}). Renuévalo en Facturación electrónica para poder firmar.`);
  }
  const signature = crypto.sign('sha256', Buffer.from(String(contentHash), 'utf8'), signer.privateKeyPem).toString('base64');
  return {
    digital_signature: signature,
    signature_certificate: { ...signer.info, algorithm: 'RSA-SHA256', signed_at: at.toISOString(), certificate_pem: signer.certificatePem },
  };
}

/** Verifica la firma de una huella con el certificado guardado. */
function verifyHash(contentHash, signatureB64, certificate) {
  if (!signatureB64 || !certificate?.certificate_pem) return null;
  try {
    return crypto.verify('sha256', Buffer.from(String(contentHash), 'utf8'), certificate.certificate_pem, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

/** Resumen para mostrar (sin el PEM). */
function summary(row, contentHashValid = true) {
  if (!row.digital_signature) return { signed: false };
  const c = row.signature_certificate || {};
  const valid = contentHashValid && verifyHash(row.content_hash, row.digital_signature, c) === true;
  return {
    signed: true,
    valid,
    subject: c.subject,
    organization: c.organization,
    serial_number: c.serial_number,
    issuer: c.issuer,
    valid_to: c.valid_to,
    signed_at: c.signed_at,
    algorithm: c.algorithm,
  };
}

module.exports = { signHash, verifyHash, summary, signerFor };
