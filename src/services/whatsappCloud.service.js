// Servicio de negocio WhatsApp Cloud API + coexistencia.
const { Op, fn, col, where: sqlWhere } = require('sequelize');
const logger = require('../config/logger') || console;
const metaClient = require('./meta/metaClient');
const { encryptToken, decryptToken } = require('../utils/metaTokenCrypto');
const { TenantMetaConfig, Tenant, Customer } = require('../models');
const { runWithTenantSchema } = require('../config/tenantContext');
const { windowStatus } = require('../utils/waWorkspacePrefs');
const { backendBaseUrl } = require('../utils/publicBaseUrl');
const { normalizeWhatsAppPhone: normalizePhone } = require('../utils/customerWhatsappPhone');

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

async function getTenantWaConfig(tenantId) {
  return TenantMetaConfig.findOne({
    where: { tenant_id: tenantId, is_active: true },
  });
}

/** Config + token del número del tenant para hablar con Meta, o error 400. */
async function getLiveSender(tenantId) {
  const config = await getTenantWaConfig(tenantId);
  if (!config?.own_phone_number_id) {
    throw httpError(400, 'WhatsApp Cloud API no está conectado para este tenant', 'WA_NOT_CONNECTED');
  }
  const token = await resolveAccessToken(config);
  if (!token) throw httpError(400, 'Token de WhatsApp no disponible', 'WA_NOT_CONNECTED');
  return { config, token };
}

// Ventana de servicio de 24h (Customer Service Window, docs de Meta): texto
// libre y adjuntos solo dentro de las 24h desde el último mensaje entrante
// del cliente; fuera de ella Meta exige una plantilla aprobada.
function assertWindowOpen(conv) {
  if (!windowStatus(conv.last_inbound_at).open) {
    throw httpError(409, 'La ventana de 24h de este contacto está cerrada -- usa una plantilla aprobada para reiniciar la conversación', 'WA_WINDOW_CLOSED');
  }
}

async function getOrCreateTenantWaConfig(tenantId) {
  const [config] = await TenantMetaConfig.findOrCreate({
    where: { tenant_id: tenantId },
    defaults: { tenant_id: tenantId, is_active: true, wa_demo_mode: false },
  });
  return config;
}

async function isDemoMode(tenantId) {
  const config = await TenantMetaConfig.findOne({ where: { tenant_id: tenantId } });
  return !!config?.wa_demo_mode;
}

async function setDemoMode(tenantId, enabled = true) {
  const config = await getOrCreateTenantWaConfig(tenantId);
  await config.update({
    wa_demo_mode: !!enabled,
    is_active: true,
    own_display_phone: config.own_display_phone || (enabled ? 'Demo Pitbox · Empresa de Pruebas' : config.own_display_phone),
  });
  return getWhatsAppStatus(tenantId);
}

async function resolveAccessToken(tenantConfig) {
  if (!tenantConfig?.own_access_token) return null;
  try {
    return decryptToken(tenantConfig.own_access_token);
  } catch (err) {
    logger.error('[WA Cloud] No se pudo descifrar token:', err.message);
    return null;
  }
}

// Coexistencia real = el número sigue en la app WhatsApp Business del celular
// (Meta: is_on_biz_app). Un número registrado solo en Cloud API no la tiene
// aunque el formulario la pida.
function isOnBusinessApp(ownedNumber, requested) {
  return !!requested && ownedNumber?.is_on_biz_app === true;
}

// En coexistencia Meta puede devolver solo el waba_id: el número se toma de la
// WABA autorizada, y si hay más de un candidato no se adivina.
function pickWabaNumber(numbers, phoneNumberId) {
  if (phoneNumberId) return numbers.find((p) => String(p.id) === String(phoneNumberId));
  const onApp = numbers.filter((p) => p.is_on_biz_app === true);
  const candidates = onApp.length ? onApp : numbers;
  if (candidates.length > 1) {
    throw httpError(409, 'La cuenta de WhatsApp tiene varios números: indica el Phone Number ID y vuelve a autorizar');
  }
  return candidates[0];
}

/**
 * Pide contactos e historial. Meta acepta cada uno una sola vez y en las 24 h
 * siguientes al onboarding; por eso la App ya debe estar suscrita y la config
 * guardada. El fallo de uno no impide pedir el otro.
 */
async function startCoexistenceSync({ config, phoneNumberId, accessToken }) {
  const errors = [];
  for (const syncType of ['smb_app_state_sync', 'history']) {
    try {
      await metaClient.requestCoexistenceSync({ phoneNumberId, accessToken, syncType });
      if (syncType === 'history') await config.update({ wa_history_synced_at: new Date() });
    } catch (err) {
      const message = err.response?.data?.error?.message || err.message;
      logger.warn(`[WA Cloud] Sync coexistencia ${syncType}: ${message}`);
      errors.push(`${syncType}: ${message}`);
    }
  }
  if (errors.length) {
    await config.update({ last_error: `Sync coexistencia: ${errors.join(' | ')}`.slice(0, 500) });
  }
}

/**
 * Completa Embedded Signup: guarda WABA + phone_number_id + token cifrado.
 */
async function completeEmbeddedSignup({
  tenantId,
  code,
  wabaId,
  phoneNumberId: requestedPhoneNumberId,
  displayPhone,
  coexistence = true,
}) {
  const metaConfig = await metaClient.getConfig();
  if (!metaConfig?.app_id || !metaConfig?.app_secret) {
    const err = new Error('Pitbox todavía no tiene App de Meta configurada');
    err.status = 400;
    throw err;
  }
  if (!code || !wabaId) {
    const err = new Error('Faltan code o waba_id');
    err.status = 400;
    throw err;
  }

  const { access_token, expires_in } = await metaClient.exchangeEmbeddedSignupCode({
    appId: metaConfig.app_id,
    appSecret: metaConfig.app_secret,
    code,
  });

  // ── Verificación de propiedad (anti cross-tenant hijack) ────────────────
  // El waba_id/phone_number_id llegan del body del request -- NO se puede
  // confiar en ellos a ciegas: si se guardaran tal cual, un tenant podría
  // (por error o a propósito) registrar el phone_number_id de OTRO tenant,
  // y los webhooks entrantes de ese número terminarían enrutados a su
  // inbox (ver resolverTenantByPhoneNumberId). Por eso acá se confirma
  // contra la Graph API, con el access_token recién canjeado, que el
  // phoneNumberId realmente pertenece al wabaId autorizado en ESTE flujo de
  // Embedded Signup -- no basta con que la llamada a Meta responda 200,
  // tiene que aparecer en la lista de números del WABA.
  const wabaPhoneNumbers = await metaClient.listWabaPhoneNumbers(wabaId, access_token);
  const ownedNumber = pickWabaNumber(wabaPhoneNumbers, requestedPhoneNumberId);
  if (!ownedNumber) {
    const err = new Error('El número de teléfono indicado no pertenece al WABA autorizado en este inicio de sesión con Meta');
    err.status = 403;
    throw err;
  }
  const phoneNumberId = String(ownedNumber.id);
  const display = ownedNumber.display_phone_number || displayPhone || null;
  const realCoexistence = isOnBusinessApp(ownedNumber, coexistence);

  // Si el número ya está activo y conectado a OTRO tenant, no se permite
  // "robarlo" -- ver también el índice único parcial en la migración
  // 2026080601, esta es la validación a nivel de aplicación (mensaje claro)
  // y esa es la garantía dura a nivel de base de datos.
  const clash = await TenantMetaConfig.findOne({
    where: {
      own_phone_number_id: String(phoneNumberId),
      is_active: true,
      tenant_id: { [Op.ne]: tenantId },
    },
  });
  if (clash) {
    logger.error(`[WA Cloud] Intento de registrar phone_number_id=${phoneNumberId} (ya activo en tenant ${clash.tenant_id}) para tenant ${tenantId}`);
    const err = new Error('Este número de WhatsApp ya está conectado a otra cuenta de Pitbox. Contacta a soporte si crees que esto es un error.');
    err.status = 409;
    throw err;
  }

  await metaClient.subscribeAppToWaba(wabaId, access_token);

  const [config] = await TenantMetaConfig.findOrCreate({ where: { tenant_id: tenantId } });
  await config.update({
    provider_mode: config.provider_mode || 'own',
    is_active: true,
    wa_demo_mode: false,
    own_waba_id: String(wabaId),
    own_phone_number_id: String(phoneNumberId),
    own_display_phone: display,
    own_access_token: encryptToken(access_token),
    own_token_expires_at: expires_in ? new Date(Date.now() + expires_in * 1000) : null,
    wa_coexistence: realCoexistence,
    connected_at: new Date(),
    disconnected_at: null,
    last_error: null,
    wa_history_synced_at: null,
  });

  // La limpieza va antes: podría borrar chats vacíos que esté creando el historial.
  const tenant = await Tenant.findByPk(tenantId);
  await purgeDemoConversations({ tenantId, schemaName: tenant?.schema_name });
  if (realCoexistence) {
    await startCoexistenceSync({ config, phoneNumberId, accessToken: access_token });
  }

  return {
    own_waba_id: config.own_waba_id,
    own_phone_number_id: config.own_phone_number_id,
    own_display_phone: config.own_display_phone,
    wa_coexistence: config.wa_coexistence,
    connected_at: config.connected_at,
  };
}

/**
 * Conecta un número usando un access token que ya tiene el negocio, sin pasar
 * por Embedded Signup.
 *
 * Dos casos reales:
 *  - **System User de Meta Business** -> token PERMANENTE (no expira mientras
 *    el usuario del sistema conserve permisos sobre el WABA). Es la forma
 *    soportada de dejar producción conectada sin reautenticar cada ~60 días.
 *  - **Número de prueba** de la App -> token temporal (24h), útil para
 *    validar el flujo completo antes de tener la WABA de producción.
 *
 * A diferencia de Embedded Signup acá no hay `code` que canjear, así que la
 * única garantía de que el token corresponde al número es preguntárselo a
 * Meta: se valida el token con /debug_token y se confirma que el
 * phone_number_id aparece entre los números del WABA. Sin esas dos
 * verificaciones, un token pegado a mano solo se descubriría inválido al
 * fallar el primer envío a un cliente real.
 */
async function connectWithToken({
  tenantId,
  accessToken,
  wabaId,
  phoneNumberId,
  displayPhone,
  coexistence = true,
  tokenSource = 'system_user',
}) {
  if (!accessToken || !wabaId || !phoneNumberId) {
    const err = new Error('access_token, waba_id y phone_number_id son requeridos');
    err.status = 400;
    throw err;
  }

  let tokenInfo = null;
  try {
    tokenInfo = await metaClient.debugToken(accessToken);
  } catch (err) {
    logger.warn('[WA Cloud] debug_token no disponible:', err.response?.data?.error?.message || err.message);
  }
  if (tokenInfo && !tokenInfo.valid) {
    const err = new Error(`Meta rechazó el token: ${tokenInfo.error || 'token inválido o expirado'}`);
    err.status = 400;
    throw err;
  }

  // El token tiene que poder VER el número que se dice estar conectando.
  const wabaPhoneNumbers = await metaClient.listWabaPhoneNumbers(wabaId, accessToken);
  const ownedNumber = wabaPhoneNumbers.find((p) => String(p.id) === String(phoneNumberId));
  if (!ownedNumber) {
    const err = new Error('El phone_number_id no pertenece a ese WABA (o el token no tiene permiso sobre él)');
    err.status = 403;
    throw err;
  }

  const clash = await TenantMetaConfig.findOne({
    where: {
      own_phone_number_id: String(phoneNumberId),
      is_active: true,
      tenant_id: { [Op.ne]: tenantId },
    },
  });
  if (clash) {
    logger.error(`[WA Cloud] phone_number_id=${phoneNumberId} ya activo en tenant ${clash.tenant_id}`);
    const err = new Error('Este número de WhatsApp ya está conectado a otra cuenta de Pitbox.');
    err.status = 409;
    throw err;
  }

  await metaClient.subscribeAppToWaba(wabaId, accessToken);

  const isPermanent = tokenSource === 'system_user' && (tokenInfo ? tokenInfo.never_expires : true);
  const realCoexistence = isOnBusinessApp(ownedNumber, coexistence);

  const [config] = await TenantMetaConfig.findOrCreate({ where: { tenant_id: tenantId } });
  await config.update({
    provider_mode: config.provider_mode || 'own',
    is_active: true,
    wa_demo_mode: false,
    own_waba_id: String(wabaId),
    own_phone_number_id: String(phoneNumberId),
    own_display_phone: ownedNumber.display_phone_number || displayPhone || null,
    own_access_token: encryptToken(accessToken),
    own_token_expires_at: tokenInfo?.never_expires ? null : (tokenInfo?.expires_at || null),
    own_token_is_permanent: isPermanent,
    own_token_source: tokenSource,
    wa_coexistence: realCoexistence,
    connected_at: new Date(),
    disconnected_at: null,
    last_error: null,
  });

  const tenant = await Tenant.findByPk(tenantId);
  await purgeDemoConversations({ tenantId, schemaName: tenant?.schema_name });
  if (realCoexistence) {
    await startCoexistenceSync({ config, phoneNumberId, accessToken });
  }

  return {
    own_waba_id: config.own_waba_id,
    own_phone_number_id: config.own_phone_number_id,
    own_display_phone: config.own_display_phone,
    wa_coexistence: config.wa_coexistence,
    own_token_is_permanent: config.own_token_is_permanent,
    own_token_source: config.own_token_source,
    token_expires_at: config.own_token_expires_at,
    quality_rating: ownedNumber.quality_rating || null,
    connected_at: config.connected_at,
  };
}

async function getWhatsAppStatus(tenantId) {
  const config = await TenantMetaConfig.findOne({ where: { tenant_id: tenantId } });
  const metaConfig = await metaClient.getConfig();
  const connected = !!(config?.own_phone_number_id && config?.own_access_token && config?.is_active);
  const demoMode = !!config?.wa_demo_mode;
  const expiresAt = config?.own_token_expires_at || null;
  return {
    connected,
    demo_mode: demoMode,
    // En demo se puede usar el inbox aunque Meta no esté vivo
    operational: connected || demoMode,
    own_waba_id: config?.own_waba_id || null,
    own_phone_number_id: config?.own_phone_number_id || null,
    own_display_phone: config?.own_display_phone || (demoMode ? 'Demo Pitbox' : null),
    wa_coexistence: !!config?.wa_coexistence,
    connected_at: config?.connected_at || null,
    last_wa_message_at: config?.last_wa_message_at || null,
    last_error: config?.last_error || null,
    token_is_permanent: !!config?.own_token_is_permanent,
    token_source: config?.own_token_source || null,
    token_expires_at: expiresAt,
    token_expired: !!(expiresAt && new Date(expiresAt).getTime() < Date.now()),
    embedded_signup_config_id: metaConfig?.embedded_signup_config_id || null,
    app_id: metaConfig?.app_id || null,
    graph_version: metaClient.GRAPH_VERSION,
    // Verify token del webhook -- SIEMPRE el propio del tenant (own_webhook_verify_token),
    // no el compartido de Superadmin: en modo 'own' cada tenant trae su propia
    // config, ver setOwnWebhookVerifyToken().
    has_webhook_verify_token: !!config?.own_webhook_verify_token,
    webhook_callback_path: '/api/webhooks/meta',
  };
}

/**
 * Guarda el verify token que el admin del tenant registra en el producto
 * Webhooks de Meta (handshake GET hub.verify_token). A propósito vive en
 * TenantMetaConfig.own_webhook_verify_token -- NO en el meta_config
 * compartido de Superadmin -- porque en provider_mode='own' la config es
 * del tenant, no de Pitbox (ver verificarHandshake() en metaClient.js, que
 * ya revisa este campo como alternativa al de Superadmin).
 */
async function setOwnWebhookVerifyToken({ tenantId, verifyToken }) {
  if (!verifyToken || !verifyToken.trim()) {
    const err = new Error('El verify token no puede estar vacío');
    err.status = 400;
    throw err;
  }
  const [config] = await TenantMetaConfig.findOrCreate({ where: { tenant_id: tenantId } });
  await config.update({ own_webhook_verify_token: verifyToken.trim() });
  return { has_webhook_verify_token: true };
}

/**
 * Borra las conversaciones/mensajes de la siembra demo (`WaMessage.source =
 * 'demo'`, ver seedWhatsAppDemo.js) de un tenant. Se llama justo después de
 * que conecta un WhatsApp REAL (Embedded Signup o token) -- si no se
 * limpiara, el inbox seguiría mostrando las conversaciones falsas junto a
 * las reales, aunque wa_demo_mode ya esté en false.
 *
 * Solo borra conversaciones que quedan sin NINGÚN mensaje real después de
 * quitar los demo -- si una conversación tiene mezcla (no debería pasar,
 * pero por si acaso) se conserva con lo real que le quede.
 */
async function purgeDemoConversations({ tenantId, schemaName }) {
  const run = async () => {
    const { WaConversation, WaMessage } = require('../models');
    const deletedMessages = await WaMessage.destroy({ where: { tenant_id: tenantId, source: 'demo' } });
    if (deletedMessages > 0) {
      const withRemainingMessages = await WaMessage.findAll({
        where: { tenant_id: tenantId },
        attributes: [[fn('DISTINCT', col('conversation_id')), 'conversation_id']],
        raw: true,
      });
      const keepIds = withRemainingMessages.map((r) => r.conversation_id);
      await WaConversation.destroy({
        where: {
          tenant_id: tenantId,
          ...(keepIds.length ? { id: { [Op.notIn]: keepIds } } : {}),
        },
      });
    }
    return deletedMessages;
  };
  try {
    const deleted = schemaName ? await runWithTenantSchema(schemaName, run) : await run();
    if (deleted > 0) logger.info(`[WA Cloud] Limpieza demo tenant=${tenantId}: ${deleted} mensajes demo borrados`);
  } catch (err) {
    // Best-effort -- una falla acá no debe tumbar la conexión real que sí funcionó.
    logger.warn('[WA Cloud] No se pudo limpiar data demo tras conectar:', err.message);
  }
}

// `inbound`: el número viene de Meta (wa_id), que ya es internacional completo;
// no se le antepone 57 aunque tenga 10 dígitos (p. ej. Belice o Islandia).
async function findOrCreateConversation({ tenantId, schemaName, phone, name, customerId, inbound = false }) {
  const waPhone = inbound ? String(phone || '').replace(/\D/g, '') : normalizePhone(phone);
  const run = async () => {
    const { WaConversation } = require('../models');
    // Chats guardados antes con el número colombiano sin indicativo: se pasan
    // al número completo, que es como Meta entrega las respuestas. La clave
    // vieja sale del número ya normalizado (los envíos llegan aquí con el 57
    // puesto), no de lo que escribió el llamador.
    const legacyPhone = /^57\d{10}$/.test(waPhone) ? waPhone.slice(2) : null;
    if (legacyPhone) {
      const exists = await WaConversation.count({ where: { tenant_id: tenantId, wa_contact_phone: waPhone } });
      if (!exists) {
        await WaConversation.update(
          { wa_contact_phone: waPhone },
          { where: { tenant_id: tenantId, wa_contact_phone: legacyPhone } },
        );
      }
    }
    let [conv] = await WaConversation.findOrCreate({
      where: { tenant_id: tenantId, wa_contact_phone: waPhone },
      defaults: {
        tenant_id: tenantId,
        wa_contact_phone: waPhone,
        wa_contact_name: name || null,
        customer_id: customerId || null,
        status: 'open',
        unread_count: 0,
      },
    });
    if (name && !conv.wa_contact_name) {
      await conv.update({ wa_contact_name: name });
    }
    if (customerId && !conv.customer_id) {
      await conv.update({ customer_id: customerId });
    }
    return conv;
  };
  return schemaName ? runWithTenantSchema(schemaName, run) : run();
}

async function appendMessage({
  tenantId,
  schemaName,
  conversationId,
  direction,
  type = 'text',
  body,
  mediaUrl,
  metaMessageId,
  status,
  sentByUserId,
  source,
  rawPayload,
}) {
  const run = async () => {
    const { WaConversation, WaMessage } = require('../models');
    if (metaMessageId) {
      const existing = await WaMessage.findOne({ where: { tenant_id: tenantId, meta_message_id: metaMessageId } });
      if (existing) return existing;
    }
    const msg = await WaMessage.create({
      tenant_id: tenantId,
      conversation_id: conversationId,
      direction,
      type,
      body: body || null,
      media_url: mediaUrl || null,
      meta_message_id: metaMessageId || null,
      status: status || (direction === 'out' ? 'sent' : 'received'),
      sent_by_user_id: sentByUserId || null,
      source: source || 'api',
      raw_payload: rawPayload || null,
    });
    const updates = {
      last_message_at: new Date(),
    };
    const convWhere = { id: conversationId, tenant_id: tenantId };
    if (direction === 'in') {
      updates.last_inbound_at = new Date();
      await WaConversation.increment('unread_count', { by: 1, where: convWhere });
    }
    await WaConversation.update(updates, { where: convWhere });
    return msg;
  };
  return schemaName ? runWithTenantSchema(schemaName, run) : run();
}

async function sendTemplateFromTenant({
  tenantId,
  to,
  templateName,
  language = 'es',
  components = [],
  userId = null,
  source = 'api',
}) {
  to = normalizePhone(to);
  const { config, token } = await getLiveSender(tenantId);
  const tenant = await Tenant.findByPk(tenantId);
  const data = await metaClient.sendWhatsAppTemplate({
    phoneNumberId: config.own_phone_number_id,
    accessToken: token,
    to,
    templateName,
    language,
    components,
  });

  const metaMessageId = data?.messages?.[0]?.id || null;
  const conv = await findOrCreateConversation({
    tenantId,
    schemaName: tenant?.schema_name,
    phone: to,
  });
  const msg = await appendMessage({
    tenantId,
    schemaName: tenant?.schema_name,
    conversationId: conv.id,
    direction: 'out',
    type: 'template',
    body: `[template:${templateName}]`,
    metaMessageId,
    status: 'sent',
    sentByUserId: userId,
    source,
    rawPayload: data,
  });
  await config.update({ last_wa_message_at: new Date(), last_error: null });
  emitConversationEvent(tenantId, conv, msg);
  return { meta: data, conversation_id: conv.id, meta_message_id: metaMessageId };
}

async function sendTextFromTenant({ tenantId, to, body, userId = null, source = 'api' }) {
  to = normalizePhone(to);
  const demoMode = await isDemoMode(tenantId);
  const tenant = await Tenant.findByPk(tenantId);

  // Modo demo: persiste localmente sin llamar a Meta.
  //
  // wa_demo_mode es un interruptor EXPLÍCITO que el admin prende a propósito
  // (para mostrarle el producto a un cliente sin arriesgar el número real) --
  // antes esta condición era `!status.connected && status.demo_mode`, así
  // que si el tenant además tenía un número de prueba de Meta conectado
  // (own_phone_number_id/own_access_token con token_source='test_number',
  // caso típico de "Empresa de Pruebas"), `connected` daba true y el demo
  // quedaba completamente inerte: cada envío intentaba la Cloud API real,
  // que para un número de prueba solo admite destinatarios pre-registrados
  // en Meta y además exige la ventana de 24h (`WA_WINDOW_CLOSED` si el
  // contacto nunca escribió primero -- el caso normal al compartir una OT).
  // Esa excepción la absorbía el catch de sendWhatsApp() y caía al enlace
  // wa.me sin avisar, dando la impresión de que "el modo demo no sirve".
  // Ahora wa_demo_mode manda siempre que esté prendido, sin importar si
  // también hay una conexión real -- para usar la conexión real, el admin
  // apaga el demo desde Configuración → WhatsApp.
  if (demoMode) {
    const conv = await findOrCreateConversation({
      tenantId,
      schemaName: tenant?.schema_name,
      phone: to,
    });
    const msg = await appendMessage({
      tenantId,
      schemaName: tenant?.schema_name,
      conversationId: conv.id,
      direction: 'out',
      type: 'text',
      body,
      metaMessageId: `demo_out_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      status: 'delivered',
      sentByUserId: userId,
      source: source === 'api' ? 'demo' : source,
    });
    const config = await getOrCreateTenantWaConfig(tenantId);
    await config.update({ last_wa_message_at: new Date(), last_error: null });
    emitConversationEvent(tenantId, conv, msg);
    return {
      meta: { demo: true },
      conversation_id: conv.id,
      meta_message_id: msg.meta_message_id,
      message: msg,
      demo: true,
    };
  }

  const { config, token } = await getLiveSender(tenantId);
  // Se valida antes de llamar a Meta (que respondería 131047) con el mismo
  // cálculo que el inbox le muestra al asesor.
  const conv = await findOrCreateConversation({ tenantId, schemaName: tenant?.schema_name, phone: to });
  assertWindowOpen(conv);

  const data = await metaClient.sendWhatsAppText({
    phoneNumberId: config.own_phone_number_id,
    accessToken: token,
    to,
    body,
  });
  const metaMessageId = data?.messages?.[0]?.id || null;
  const msg = await appendMessage({
    tenantId,
    schemaName: tenant?.schema_name,
    conversationId: conv.id,
    direction: 'out',
    type: 'text',
    body,
    metaMessageId,
    status: 'sent',
    sentByUserId: userId,
    source,
    rawPayload: data,
  });
  await config.update({ last_wa_message_at: new Date(), last_error: null });
  emitConversationEvent(tenantId, conv, msg);
  return { meta: data, conversation_id: conv.id, meta_message_id: metaMessageId, message: msg };
}

/**
 * Simula un mensaje entrante del cliente (solo demo) — para demos comerciales.
 */
async function simulateInboundDemo({
  tenantId,
  phone,
  name,
  body,
  type = 'text',
  mediaUrl = null,
}) {
  const status = await getWhatsAppStatus(tenantId);
  if (!status.demo_mode) {
    const err = new Error('El modo demo no está activo para este tenant');
    err.status = 400;
    throw err;
  }
  const tenant = await Tenant.findByPk(tenantId);
  const conv = await findOrCreateConversation({
    tenantId,
    schemaName: tenant?.schema_name,
    phone,
    name,
  });
  const msg = await appendMessage({
    tenantId,
    schemaName: tenant?.schema_name,
    conversationId: conv.id,
    direction: 'in',
    type,
    body,
    mediaUrl,
    metaMessageId: `demo_in_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    status: 'received',
    source: 'demo',
  });
  // Refrescar unread / last_inbound
  const { WaConversation } = require('../models');
  const run = async () => WaConversation.findByPk(conv.id);
  const fresh = tenant?.schema_name
    ? await runWithTenantSchema(tenant.schema_name, run)
    : await run();
  emitConversationEvent(tenantId, fresh || conv, msg);
  return { conversation: fresh || conv, message: msg };
}

async function resolverTenantByPhoneNumberId(phoneNumberId) {
  if (!phoneNumberId) return null;
  return TenantMetaConfig.findOne({
    where: {
      own_phone_number_id: String(phoneNumberId),
      is_active: true,
    },
  });
}

const INBOUND_MEDIA_TYPES = ['image', 'audio', 'video', 'document', 'sticker', 'voice'];

const MEDIA_LABELS = {
  image: '📷 Imagen',
  audio: '🎤 Audio',
  voice: '🎤 Audio',
  video: '🎬 Video',
  sticker: '🩷 Sticker',
  document: '📎 Archivo',
};

function extractInboundText(message) {
  if (!message) return { type: 'unknown', body: null, mediaId: null };
  if (message.type === 'text') return { type: 'text', body: message.text?.body || null, mediaId: null };
  if (message.type === 'button') {
    return { type: 'button', body: message.button?.text || message.button?.payload || null, mediaId: null };
  }
  if (message.type === 'interactive') {
    const title = message.interactive?.button_reply?.title
      || message.interactive?.list_reply?.title
      || null;
    return { type: 'interactive', body: title, mediaId: null };
  }

  if (INBOUND_MEDIA_TYPES.includes(message.type)) {
    const node = message[message.type] || {};
    const label = node.caption
      || node.filename
      || MEDIA_LABELS[message.type]
      || `[${message.type}]`;
    return {
      type: message.type === 'voice' ? 'audio' : message.type,
      body: label,
      mediaId: node.id || null,
      mimeType: node.mime_type || null,
      filename: node.filename || null,
    };
  }

  if (message.type === 'media_placeholder') {
    return { type: 'media_placeholder', body: MEDIA_LABELS.document, mediaId: null };
  }

  return { type: message.type || 'unknown', body: `[${message.type || 'media'}]`, mediaId: null };
}

const HISTORY_STATUS = { DELIVERED: 'delivered', READ: 'read', PLAYED: 'read', ERROR: 'failed' };

async function importHistoryThread({ tenant, businessPhone, thread }) {
  const phone = String(thread.context?.wa_id || thread.id || '');
  if (!/^\d+$/.test(phone)) {
    logger.warn('[WA Cloud] Historial: hilo sin teléfono, se omite');
    return;
  }
  const messages = [...new Map((thread.messages || []).filter((m) => m.id).map((m) => [m.id, m])).values()];
  if (!messages.length) return;

  const conv = await findOrCreateConversation({
    tenantId: tenant.id, schemaName: tenant.schema_name, phone, inbound: true,
  });

  const run = async () => {
    const { WaConversation, WaMessage } = require('../models');
    const existing = await WaMessage.findAll({
      where: { tenant_id: tenant.id, meta_message_id: { [Op.in]: messages.map((m) => m.id) } },
      attributes: ['meta_message_id'],
      raw: true,
    });
    const known = new Set(existing.map((m) => m.meta_message_id));
    const rows = messages.filter((m) => !known.has(m.id)).map((m) => {
      const out = String(m.from || '').replace(/\D/g, '') === businessPhone;
      const { type, body } = extractInboundText(m);
      return {
        tenant_id: tenant.id,
        conversation_id: conv.id,
        direction: out ? 'out' : 'in',
        type,
        body,
        meta_message_id: m.id,
        status: out ? (HISTORY_STATUS[m.history_context?.status] || 'sent') : 'received',
        source: 'history',
        raw_payload: m,
        created_at: new Date(Number(m.timestamp) * 1000),
      };
    });
    if (!rows.length) return;
    await WaMessage.bulkCreate(rows);

    // Sin tocar unread_count ni last_inbound_at: un mensaje viejo no es nuevo
    // ni abre la ventana de 24 h de Cloud API.
    const lastAt = new Date(Math.max(...rows.map((r) => r.created_at.getTime())));
    await WaConversation.update({ last_message_at: lastAt }, {
      where: {
        id: conv.id,
        tenant_id: tenant.id,
        last_message_at: { [Op.or]: [null, { [Op.lt]: lastAt }] },
      },
    });
  };
  await (tenant.schema_name ? runWithTenantSchema(tenant.schema_name, run) : run());
}

/** Importa el historial que Meta envía por webhook tras activar la coexistencia. */
async function ingestHistory({ phoneNumberId, businessPhone, history }) {
  const tenantConfig = await resolverTenantByPhoneNumberId(phoneNumberId);
  if (!tenantConfig) {
    logger.warn(`[WA Cloud] Historial sin tenant para phone_number_id=${phoneNumberId}`);
    return;
  }
  const tenant = await Tenant.findByPk(tenantConfig.tenant_id);
  if (!tenant) return;

  const business = String(businessPhone || '').replace(/\D/g, '');
  for (const chunk of history || []) {
    if (chunk.errors?.length) {
      const message = chunk.errors.map((e) => e.message || e.title || e.code).join(' | ');
      await tenantConfig.update({ last_error: `Historial de WhatsApp: ${message}`.slice(0, 500) });
    }
    for (const thread of chunk.threads || []) {
      try {
        await importHistoryThread({ tenant, businessPhone: business, thread });
      } catch (err) {
        logger.error(`[WA Cloud] Error importando hilo del historial: ${err.message}`);
      }
    }
  }
}

/**
 * Descarga un media entrante de Meta y lo guarda en nuestro storage.
 *
 * El webhook solo trae un `media_id` y la URL que devuelve Meta es temporal y
 * exige el header Authorization -- no se puede guardar tal cual ni mostrarla
 * en el inbox. Antes esto no se hacía: los mensajes con foto/audio/PDF del
 * cliente se guardaban como `[image]` sin archivo, así que el asesor veía que
 * "algo" llegó pero no podía abrirlo. Es best-effort a propósito: si la
 * descarga falla, igual se persiste el mensaje con su etiqueta para no perder
 * la traza de la conversación.
 */
async function downloadInboundMedia({ mediaId, accessToken, tenantId, type, filename, mimeType }) {
  if (!mediaId || !accessToken) return null;
  try {
    const meta = await metaClient.getMediaUrl(mediaId, accessToken);
    if (!meta?.url) return null;

    const buffer = await metaClient.downloadMedia(meta.url, accessToken);
    const { uploadToCloudinary } = require('../utils/uploadToCloudinary');
    const uploaded = await uploadToCloudinary(
      buffer,
      filename || `wa-in-${type}-${Date.now()}`,
      `whatsapp/${tenantId}/inbound`,
      { mimeType: meta.mime_type || mimeType, waType: type }
    );

    let url = uploaded.url;
    if (url && url.startsWith('/')) {
      url = `${backendBaseUrl()}${url}`;
    }
    return url || null;
  } catch (err) {
    logger.warn(`[WA Cloud] No se pudo descargar media ${mediaId}: ${err.response?.data?.error?.message || err.message}`);
    return null;
  }
}

/**
 * Procesa un mensaje inbound o echo de coexistencia.
 */
async function ingestInboundWhatsApp({
  phoneNumberId,
  contactPhone,
  contactName,
  message,
  source = 'webhook',
}) {
  const tenantConfig = await resolverTenantByPhoneNumberId(phoneNumberId);
  if (!tenantConfig) {
    logger.warn(`[WA Cloud] Sin tenant para phone_number_id=${phoneNumberId}`);
    return null;
  }
  const tenant = await Tenant.findByPk(tenantConfig.tenant_id);
  if (!tenant) return null;

  const { type, body, mediaId, mimeType, filename } = extractInboundText(message);
  // wa_id de Meta: ya es el número internacional completo (sin anteponer 57).
  const phone = String(contactPhone || message?.from || '').replace(/\D/g, '');
  if (!phone) return null;

  let mediaUrl = null;
  if (mediaId) {
    const token = await resolveAccessToken(tenantConfig);
    mediaUrl = await downloadInboundMedia({
      mediaId,
      accessToken: token,
      tenantId: tenant.id,
      type,
      filename,
      mimeType,
    });
  }

  let customerId = null;
  const findCustomer = async () => {
    const { Customer: Cust } = require('../models');
    // Match exacto primero (normal si el número ya se guardó "limpio"), y
    // como respaldo, comparación normalizada por los últimos 10 dígitos --
    // pero normalizando TAMBIÉN el valor guardado en `phone` (quitando
    // espacios/guiones/+) en vez de un ILIKE crudo contra el string tal
    // cual está en BD. Antes, un cliente guardado como "+57 300 123 4567"
    // nunca hacía match porque el ILIKE comparaba caracteres literales, no
    // dígitos -- y a la inversa, un ILIKE sin normalizar es más propenso a
    // falsos positivos entre dos números que casualmente comparten los
    // mismos caracteres finales pero con separadores distintos.
    const last10 = phone.slice(-10);
    const c = await Cust.findOne({
      where: {
        tenant_id: tenant.id,
        [Op.or]: [
          { phone },
          sqlWhere(fn('regexp_replace', col('phone'), '\\D', '', 'g'), { [Op.like]: `%${last10}` }),
        ],
      },
    });
    return c?.id || null;
  };
  try {
    customerId = tenant.schema_name
      ? await runWithTenantSchema(tenant.schema_name, findCustomer)
      : await findCustomer();
  } catch (_) { /* customer opcional */ }

  const conv = await findOrCreateConversation({
    tenantId: tenant.id,
    schemaName: tenant.schema_name,
    phone,
    name: contactName,
    customerId,
    inbound: true,
  });

  const msg = await appendMessage({
    tenantId: tenant.id,
    schemaName: tenant.schema_name,
    conversationId: conv.id,
    direction: source === 'app_echo' ? 'out' : 'in',
    type,
    body,
    mediaUrl,
    metaMessageId: message?.id || null,
    status: source === 'app_echo' ? 'sent' : 'received',
    source,
    rawPayload: message,
  });

  await tenantConfig.update({ last_wa_message_at: new Date(), last_error: null });

  const freshConv = await (async () => {
    const { WaConversation } = require('../models');
    const run = async () => WaConversation.findByPk(conv.id);
    return tenant.schema_name ? runWithTenantSchema(tenant.schema_name, run) : run();
  })();
  emitConversationEvent(tenant.id, freshConv || conv, msg);

  return { tenantId: tenant.id, conversationId: conv.id, messageId: msg.id };
}

/**
 * Aplica un cambio de estado (sent/delivered/read/failed) que llega por
 * webhook a la fila local del mensaje.
 *
 * El webhook entra SIN sesión autenticada, así que no hay search_path de
 * tenant fijado: `WaMessage.update()` a secas apuntaba al schema por defecto
 * y en los tenants con schema propio (la mayoría) no encontraba la fila --
 * los ticks de entregado/leído quedaban congelados en "sent" aunque el
 * evento de socket sí se emitiera. Por eso acá se resuelve el schema del
 * tenant igual que en ingestInboundWhatsApp.
 */
async function updateMessageStatus({ metaMessageId, status, tenantId }) {
  // Sin tenant (número no registrado) no se toca nada: un update solo por
  // meta_message_id podría alcanzar filas de otro tenant en el schema común.
  if (!metaMessageId || !status || !tenantId) return;
  try {
    const { WaMessage } = require('../models');
    const run = async () => WaMessage.update(
      { status },
      { where: { tenant_id: tenantId, meta_message_id: metaMessageId } }
    );

    const tenant = await Tenant.findByPk(tenantId);
    await (tenant?.schema_name ? runWithTenantSchema(tenant.schema_name, run) : run());

    try {
      const { emitWaTenant } = require('./whatsappNotifications.socket');
      emitWaTenant(tenantId, 'wa:message-status', { meta_message_id: metaMessageId, status });
    } catch (_) { /* socket opcional */ }
  } catch (err) {
    logger.debug?.(`[WA Cloud] status update skip: ${err.message}`);
  }
}

async function disconnectWhatsApp(tenantId) {
  const config = await TenantMetaConfig.findOne({ where: { tenant_id: tenantId } });
  if (!config) {
    const err = new Error('No hay configuración WhatsApp para este tenant');
    err.status = 404;
    throw err;
  }
  await config.update({
    is_active: false,
    own_access_token: null,
    own_token_expires_at: null,
    disconnected_at: new Date(),
    last_error: null,
  });
  return { disconnected: true };
}

function emitConversationEvent(tenantId, conversation, message) {
  try {
    const { emitWaConversationEvent } = require('./whatsappNotifications.socket');
    const payload = {
      conversation_id: conversation.id,
      conversation: {
        id: conversation.id,
        wa_contact_phone: conversation.wa_contact_phone,
        wa_contact_name: conversation.wa_contact_name,
        assigned_user_id: conversation.assigned_user_id,
        unread_count: conversation.unread_count,
        last_message_at: conversation.last_message_at,
        status: conversation.status,
      },
      message: message
        ? {
            id: message.id,
            conversation_id: message.conversation_id,
            direction: message.direction,
            type: message.type,
            body: message.body,
            media_url: message.media_url,
            status: message.status,
            source: message.source,
            created_at: message.created_at,
          }
        : null,
    };
    emitWaConversationEvent(
      tenantId,
      { conversationId: conversation.id, userId: conversation.assigned_user_id },
      'wa:new-message',
      payload,
    );
  } catch (_) { /* socket opcional en tests/serverless */ }
}


async function sendMediaFromTenant({
  tenantId,
  to,
  type,
  fileBuffer,
  mimeType,
  filename,
  caption = null,
  userId = null,
  source = 'api',
}) {
  to = normalizePhone(to);
  const demoMode = await isDemoMode(tenantId);
  const tenant = await Tenant.findByPk(tenantId);
  const { uploadToCloudinary } = require('../utils/uploadToCloudinary');

  // Siempre guardamos copia en nuestro storage (demo y live)
  const uploaded = await uploadToCloudinary(
    fileBuffer,
    filename || `wa-${type}-${Date.now()}`,
    `whatsapp/${tenantId}`,
    { mimeType, waType: type }
  );
  let mediaUrl = uploaded.url;
  if (mediaUrl && mediaUrl.startsWith('/')) {
    mediaUrl = `${backendBaseUrl()}${mediaUrl}`;
  }
  // Nunca usar FRONTEND_URL como host de media (rompe audio/archivos)
  if (mediaUrl && process.env.FRONTEND_URL && mediaUrl.startsWith(process.env.FRONTEND_URL)) {
    const port = process.env.PORT || 5001;
    mediaUrl = mediaUrl.replace(process.env.FRONTEND_URL.replace(/\/$/, ''), `http://localhost:${port}`);
  }

  const bodyLabel = caption
    || (type === 'audio' ? '🎤 Audio'
      : type === 'image' ? '📷 Imagen'
        : type === 'video' ? '🎬 Video'
          : `📎 ${filename || 'Archivo'}`);

  // Igual que en sendTextFromTenant: el demo manda aunque haya conexión real.
  if (demoMode) {
    const conv = await findOrCreateConversation({
      tenantId,
      schemaName: tenant?.schema_name,
      phone: to,
    });
    const msg = await appendMessage({
      tenantId,
      schemaName: tenant?.schema_name,
      conversationId: conv.id,
      direction: 'out',
      type,
      body: bodyLabel,
      mediaUrl,
      metaMessageId: `demo_media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      status: 'delivered',
      sentByUserId: userId,
      source: source === 'api' ? 'demo' : source,
      rawPayload: {
        mimeType,
        filename,
        demo: true,
        resource_type: uploaded.resource_type,
        format: uploaded.format || null,
      },
    });
    const config = await getOrCreateTenantWaConfig(tenantId);
    await config.update({ last_wa_message_at: new Date(), last_error: null });
    emitConversationEvent(tenantId, conv, msg);
    return {
      meta: { demo: true },
      conversation_id: conv.id,
      meta_message_id: msg.meta_message_id,
      message: msg,
      demo: true,
    };
  }

  const { config, token } = await getLiveSender(tenantId);
  // Antes de gastar la subida del binario a Meta.
  const conv = await findOrCreateConversation({ tenantId, schemaName: tenant?.schema_name, phone: to });
  assertWindowOpen(conv);

  const uploadedMeta = await metaClient.uploadWhatsAppMediaBinary({
    phoneNumberId: config.own_phone_number_id,
    accessToken: token,
    fileBuffer,
    mimeType,
    filename: filename || 'file',
  });
  const mediaId = uploadedMeta?.id;
  if (!mediaId) {
    const err = new Error('Meta no devolvió media id');
    err.status = 502;
    throw err;
  }

  const data = await metaClient.sendWhatsAppMedia({
    phoneNumberId: config.own_phone_number_id,
    accessToken: token,
    to,
    type,
    mediaId,
    caption,
    filename,
  });

  const metaMessageId = data?.messages?.[0]?.id || null;
  const msg = await appendMessage({
    tenantId,
    schemaName: tenant?.schema_name,
    conversationId: conv.id,
    direction: 'out',
    type,
    body: bodyLabel,
    mediaUrl,
    metaMessageId,
    status: 'sent',
    sentByUserId: userId,
    source,
    rawPayload: { ...data, mimeType, filename, meta_media_id: mediaId, resource_type: uploaded.resource_type },
  });
  await config.update({ last_wa_message_at: new Date(), last_error: null });
  emitConversationEvent(tenantId, conv, msg);
  return { meta: data, conversation_id: conv.id, meta_message_id: metaMessageId, message: msg };
}


/**
 * Confirma la lectura en WhatsApp (checks azules del lado del cliente).
 * Best-effort: el inbox local ya se marcó leído aunque Meta falle.
 */
async function markReadOnMeta({ tenantId, metaMessageId }) {
  if (!metaMessageId || String(metaMessageId).startsWith('demo_')) return null;
  const config = await getTenantWaConfig(tenantId);
  if (!config?.own_phone_number_id) return null;
  const token = await resolveAccessToken(config);
  if (!token) return null;
  try {
    return await metaClient.markMessageRead({
      phoneNumberId: config.own_phone_number_id,
      accessToken: token,
      metaMessageId,
    });
  } catch (err) {
    logger.debug?.(`[WA Cloud] markRead skip: ${err.message}`);
    return null;
  }
}

module.exports = {
  normalizePhone,
  completeEmbeddedSignup,
  connectWithToken,
  setOwnWebhookVerifyToken,
  markReadOnMeta,
  extractInboundText,
  getWhatsAppStatus,
  sendTemplateFromTenant,
  sendTextFromTenant,
  ingestInboundWhatsApp,
  ingestHistory,
  updateMessageStatus,
  disconnectWhatsApp,
  resolverTenantByPhoneNumberId,
  findOrCreateConversation,
  resolveAccessToken,
  getTenantWaConfig,
  getOrCreateTenantWaConfig,
  emitConversationEvent,
  isDemoMode,
  setDemoMode,
  simulateInboundDemo,
  appendMessage,
  sendMediaFromTenant,
};
