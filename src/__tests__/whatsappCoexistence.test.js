jest.mock('../models', () => ({
  TenantMetaConfig: { findOne: jest.fn(), findOrCreate: jest.fn() },
  Tenant: { findByPk: jest.fn() },
  Customer: {},
  WaMessage: { findAll: jest.fn(), bulkCreate: jest.fn(), destroy: jest.fn() },
  WaConversation: {
    findOrCreate: jest.fn(), update: jest.fn(), increment: jest.fn(), count: jest.fn(), destroy: jest.fn(),
  },
}));
jest.mock('../config/tenantContext', () => ({
  runWithTenantSchema: jest.fn((schema, fn) => fn()),
}));
jest.mock('../config/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));

const axios = require('axios');
const metaClient = require('../services/meta/metaClient');
const { TenantMetaConfig, Tenant, WaMessage, WaConversation } = require('../models');
const { runWithTenantSchema } = require('../config/tenantContext');
const waCloud = require('../services/whatsappCloud.service');
const { handleWebhook } = require('../controllers/metaWebhook.controller');

const WABA_ID = '111';
const PHONE_ID = '222';
const BUSINESS = '573127015268';
const CONTACT = '573001112233';

let row;
let calls;
let failures;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.META_TOKEN_ENCRYPTION_KEY = 'b'.repeat(64);
  calls = [];
  failures = {};
  row = {
    tenant_id: 't1',
    update: jest.fn(async (values) => {
      calls.push('own_waba_id' in values ? 'save' : 'update');
      Object.assign(row, values);
    }),
  };
  TenantMetaConfig.findOne.mockResolvedValue(null);
  TenantMetaConfig.findOrCreate.mockResolvedValue([row]);
  Tenant.findByPk.mockResolvedValue({ id: 't1', schema_name: 'tenant_uno' });
  WaMessage.destroy.mockImplementation(async () => { calls.push('purge'); return 0; });
  WaMessage.findAll.mockResolvedValue([]);
  WaConversation.count.mockResolvedValue(1);
  WaConversation.findOrCreate.mockResolvedValue([{ id: 'conv1', wa_contact_name: 'Ana' }]);

  jest.spyOn(metaClient, 'getConfig').mockResolvedValue({ app_id: 'app', app_secret: 'secret' });
  jest.spyOn(metaClient, 'exchangeEmbeddedSignupCode').mockResolvedValue({ access_token: 'tok' });
  jest.spyOn(metaClient, 'listWabaPhoneNumbers').mockResolvedValue([
    { id: PHONE_ID, display_phone_number: '+57 312 7015268', is_on_biz_app: true },
  ]);
  // Como axios real: un 4xx rechaza salvo que validateStatus lo acepte.
  axios.post.mockImplementation(async (url, body, options = {}) => {
    const name = url.endsWith('/subscribed_apps') ? 'subscribe' : body.sync_type;
    calls.push(name);
    if (failures[name] && !options.validateStatus?.(400)) {
      const err = new Error('Request failed with status code 400');
      err.response = { status: 400, data: { error: { message: failures[name] } } };
      throw err;
    }
    return { data: failures[name] ? { error: { message: failures[name] } } : { success: true } };
  });
});

const signup = (extra = {}) => waCloud.completeEmbeddedSignup({
  tenantId: 't1', code: 'code', wabaId: WABA_ID, ...extra,
});

describe('completeEmbeddedSignup en coexistencia', () => {
  it('obtiene de la WABA el número que Meta no envía', async () => {
    const result = await signup();
    expect(result.own_phone_number_id).toBe(PHONE_ID);
  });

  it('entre varios números elige el único que está en la app', async () => {
    metaClient.listWabaPhoneNumbers.mockResolvedValue([
      { id: '999', is_on_biz_app: false },
      { id: PHONE_ID, is_on_biz_app: true },
    ]);
    expect((await signup()).own_phone_number_id).toBe(PHONE_ID);
  });

  it('no adivina si hay varios números posibles', async () => {
    metaClient.listWabaPhoneNumbers.mockResolvedValue([
      { id: '998', is_on_biz_app: true },
      { id: '999', is_on_biz_app: true },
    ]);
    await expect(signup()).rejects.toMatchObject({ status: 409 });
    expect(row.update).not.toHaveBeenCalled();
  });

  it('sigue rechazando un número ajeno a la WABA', async () => {
    await expect(signup({ phoneNumberId: 'ajeno' })).rejects.toMatchObject({ status: 403 });
  });

  it('suscribe la app, guarda y limpia el demo antes de pedir cada sync', async () => {
    await signup();
    expect(calls.filter((c) => c !== 'update'))
      .toEqual(['subscribe', 'save', 'purge', 'smb_app_state_sync', 'history']);
    expect(axios.post.mock.calls[0][0]).toMatch(new RegExp(`/${WABA_ID}/subscribed_apps$`));
    expect(axios.post.mock.calls[0][2].headers.Authorization).toBe('Bearer tok');
    expect(row.wa_history_synced_at).toBeInstanceOf(Date);
  });

  it('si no puede suscribir la app, no guarda ni gasta los sync de un solo uso', async () => {
    failures.subscribe = 'sin permiso';
    await expect(signup()).rejects.toThrow();
    expect(calls).toEqual(['subscribe']);
  });

  it('un 4xx al pedir el historial queda como error y no como sincronizado', async () => {
    failures.history = 'plazo vencido';
    await signup();
    expect(row.wa_history_synced_at).toBeNull();
    expect(row.last_error).toContain('plazo vencido');
  });

  it('si fallan los contactos, pide el historial y conserva el error', async () => {
    failures.smb_app_state_sync = 'contactos rechazados';
    await signup();
    expect(calls).toContain('history');
    expect(row.wa_history_synced_at).toBeInstanceOf(Date);
    expect(row.last_error).toContain('contactos rechazados');
  });
});

describe('connectWithToken', () => {
  it('también suscribe la app antes de guardar', async () => {
    jest.spyOn(metaClient, 'debugToken').mockResolvedValue({ valid: true, never_expires: true });
    await waCloud.connectWithToken({
      tenantId: 't1', accessToken: 'tok', wabaId: WABA_ID, phoneNumberId: PHONE_ID,
    });
    expect(calls.slice(0, 2)).toEqual(['subscribe', 'save']);
  });
});

describe('webhook history', () => {
  const inbound = {
    id: 'm1', from: CONTACT, timestamp: '1760000000', type: 'text', text: { body: 'Hola' },
    history_context: { status: 'READ' },
  };
  const outbound = {
    id: 'm2', from: BUSINESS, to: CONTACT, timestamp: '1760000100', type: 'media_placeholder',
    history_context: { status: 'PLAYED' },
  };

  const send = async (history) => {
    jest.spyOn(metaClient, 'resolveAppSecretForWaba').mockResolvedValue({ appSecret: 's' });
    jest.spyOn(metaClient, 'verificarFirmaWebhook').mockResolvedValue(true);
    TenantMetaConfig.findOne.mockResolvedValue(row);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await handleWebhook({
      headers: {},
      body: {
        object: 'whatsapp_business_account',
        entry: [{
          id: WABA_ID,
          changes: [{
            field: 'history',
            value: {
              metadata: { phone_number_id: PHONE_ID, display_phone_number: BUSINESS },
              history,
            },
          }],
        }],
      },
    }, res);
    expect(res.status).toHaveBeenCalledWith(200);
  };

  it('guarda dirección, fecha y estado originales en el schema del tenant', async () => {
    await send([{ threads: [{ id: CONTACT, messages: [inbound, outbound] }] }]);

    expect(runWithTenantSchema).toHaveBeenCalledWith('tenant_uno', expect.any(Function));
    expect(WaMessage.bulkCreate.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        tenant_id: 't1', conversation_id: 'conv1', meta_message_id: 'm1', direction: 'in',
        status: 'received', body: 'Hola', source: 'history', created_at: new Date(1760000000000),
      }),
      expect.objectContaining({
        meta_message_id: 'm2', direction: 'out', status: 'read', body: '📎 Archivo',
        created_at: new Date(1760000100000),
      }),
    ]);
  });

  it('no marca no leídos ni abre la ventana de 24 horas', async () => {
    await send([{ threads: [{ id: CONTACT, messages: [inbound] }] }]);

    expect(WaConversation.increment).not.toHaveBeenCalled();
    expect(WaConversation.update.mock.calls.map(([values]) => values))
      .toEqual([{ last_message_at: new Date(1760000000000) }]);
  });

  it('no duplica mensajes ya guardados ni repetidos en el mismo envío', async () => {
    WaMessage.findAll.mockResolvedValue([{ meta_message_id: 'm1' }]);
    await send([{ threads: [{ id: CONTACT, messages: [inbound, outbound, outbound] }] }]);
    expect(WaMessage.bulkCreate.mock.calls[0][0].map((m) => m.meta_message_id)).toEqual(['m2']);
  });

  it('usa context.wa_id y omite hilos sin teléfono', async () => {
    await send([{
      threads: [
        { id: 'CO.12345', messages: [inbound] },
        { id: 'CO.12345', context: { wa_id: CONTACT }, messages: [inbound] },
      ],
    }]);
    expect(WaConversation.findOrCreate).toHaveBeenCalledTimes(1);
    expect(WaConversation.findOrCreate.mock.calls[0][0].where.wa_contact_phone).toBe(CONTACT);
  });

  it('si falla un hilo, importa los demás', async () => {
    WaMessage.bulkCreate.mockRejectedValueOnce(new Error('bd'));
    await send([{
      threads: [
        { id: CONTACT, messages: [inbound] },
        { id: '573009998877', messages: [outbound] },
      ],
    }]);
    expect(WaMessage.bulkCreate).toHaveBeenCalledTimes(2);
  });

  it('registra el motivo si el negocio no comparte el historial', async () => {
    await send([{ errors: [{ code: 2593109, message: 'History sharing declined' }] }]);
    expect(row.last_error).toContain('History sharing declined');
    expect(WaMessage.bulkCreate).not.toHaveBeenCalled();
  });
});
