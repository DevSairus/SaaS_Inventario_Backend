const User = require('../models/User');
const { Op } = require('sequelize');
const { validationResult } = require('express-validator');
const bcrypt = require('bcryptjs');
const audit = require('../utils/audit');
const identity = require('../services/auth/identity.service');
const {
  addTenantScope,
  addTenantData,
  validateTenantOwnership,
} = require('../utils/tenantScope');

// Obtener todos los usuarios (admin)
const getAllUsers = async (req, res) => {
  try {
    const { page = 1, limit = 10, role, search, is_active, has_system_access } = req.query;
    const safeLimit  = Math.min(Math.max(1, parseInt(limit)  || 10), 200);
    const safePage   = Math.max(1, parseInt(page) || 1);

    let where = {
      role: {
        [Op.in]: ['admin', 'manager', 'seller', 'warehouse_keeper', 'inventory_lead', 'accountant', 'accounting_assistant', 'user', 'viewer', 'technician']
      },
      // Por defecto mostrar solo activos; el frontend puede pedir todos con is_active=all
      is_active: true,
    };

    if (role) {
      where.role = role;
    }

    if (is_active === 'false') {
      where.is_active = false;
    } else if (is_active === 'all') {
      delete where.is_active; // sin filtro → muestra todos
    }

    // Por defecto "all" (no romper los selectores de técnico de OT/venta/
    // comisiones, que deben seguir listando a todos los técnicos activos).
    if (has_system_access === 'true') {
      where.has_system_access = true;
    } else if (has_system_access === 'false') {
      where.has_system_access = false;
    }

    if (search) {
      where[Op.or] = [
        { first_name: { [Op.iLike]: `%${search}%` } },
        { last_name: { [Op.iLike]: `%${search}%` } },
        { email: { [Op.iLike]: `%${search}%` } },
      ];
    }

    // Agregar tenant_id automáticamente
    where = addTenantScope(where, req);

    const { count, rows: users } = await User.findAndCountAll({
      where,
      attributes: { exclude: ['password_hash'] },
      limit: safeLimit,
      offset: (safePage - 1) * safeLimit,
      order: [['created_at', 'DESC']],
    });

    res.status(200).json({
      success: true,
      data: {
        users,
        currentPage: safePage,
        totalPages: Math.ceil(count / safeLimit),
        totalItems: count,
      },
    });
  } catch (error) {
    console.error('Error obteniendo usuarios:', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener usuarios',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};
// Obtener usuario por ID
const getUserById = async (req, res) => {
  try {
    const { id } = req.params;

    let where = { id };
    where = addTenantScope(where, req);

    const user = await User.findOne({
      where,
      attributes: { exclude: ['password_hash'] },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado',
      });
    }

    // Validar ownership
    if (!validateTenantOwnership(user, req)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permiso para ver este usuario',
      });
    }

    // Solo roles con gestión o el mismo usuario pueden ver detalles
    const managerRoles = ['super_admin', 'admin', 'manager', 'seller'];
    if (!managerRoles.includes(req.user.role) && req.user.id !== id) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permisos para ver este usuario',
      });
    }

    res.status(200).json({
      success: true,
      data: { user },
    });
  } catch (error) {
    console.error('Error obteniendo usuario:', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener usuario',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Obtener perfil del usuario actual
const getProfile = async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id, {
      attributes: { exclude: ['password_hash'] },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado',
      });
    }

    res.status(200).json({
      success: true,
      data: { user },
    });
  } catch (error) {
    console.error('Error obteniendo perfil:', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener perfil',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Actualizar perfil del usuario actual
const updateProfile = async (req, res) => {
  try {
    const { first_name, last_name, phone, address } = req.body;

    const user = await User.findByPk(req.user.id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado',
      });
    }

    await user.update({
      first_name,
      last_name,
      phone,
      address,
    });
    // Nombre y teléfono iguales en todas las empresas de la persona.
    await identity.syncIdentityProfile(user, { first_name, last_name, phone });

    const userResponse = user.toJSON();
    delete userResponse.password_hash;

    res.status(200).json({
      success: true,
      message: 'Perfil actualizado exitosamente',
      data: { user: userResponse },
    });
  } catch (error) {
    console.error('Error actualizando perfil:', error);
    res.status(500).json({
      success: false,
      message: 'Error al actualizar perfil',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Cambiar contraseña
const changePassword = async (req, res) => {
  try {
    const { current_password, new_password } = req.body;

    // Mismo mínimo que el login (auth.controller) y el restablecimiento por
    // enlace: sin esto se podía guardar una clave más corta con la que luego
    // no se puede iniciar sesión.
    if (!current_password || typeof new_password !== 'string' || new_password.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'La nueva contraseña debe tener al menos 8 caracteres',
      });
    }

    const user = await User.findByPk(req.user.id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado',
      });
    }

    // Verificar contraseña actual
    const isValidPassword = await bcrypt.compare(
      current_password,
      user.password_hash
    );

    if (!isValidPassword) {
      return res.status(400).json({
        success: false,
        message: 'La contraseña actual es incorrecta',
      });
    }

    // Actualizar contraseña -- en todas las empresas de la persona (una fila
    // por empresa con la misma contraseña, ver services/auth/identity.service.js).
    const hashedPassword = await bcrypt.hash(new_password, 12);
    await user.update({ password_hash: hashedPassword });
    await identity.setIdentityPassword(user, hashedPassword);

    setImmediate(() => audit({ tenant_id: user.tenant_id, user_id: user.id, action: 'CHANGE_PASSWORD', entity: 'user', entity_id: user.id, changes: {}, req }));

    res.status(200).json({
      success: true,
      message: 'Contraseña actualizada exitosamente',
    });
  } catch (error) {
    console.error('Error cambiando contraseña:', error);
    res.status(500).json({
      success: false,
      message: 'Error al cambiar contraseña',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Crear usuario (admin)
const createUser = async (req, res) => {
  try {
    const {
      email,
      password,
      role,
      first_name,
      last_name,
      phone,
      cedula,
      has_system_access,
    } = req.body;

    // Validar rol (excluir super_admin que solo se crea desde backend)
    const validRoles = ['admin', 'manager', 'seller', 'warehouse_keeper', 'inventory_lead', 'accountant', 'accounting_assistant', 'user', 'viewer', 'technician'];
    if (role && !validRoles.includes(role)) {
      return res.status(400).json({
        success: false,
        message: `Rol inválido. Los roles permitidos son: ${validRoles.join(', ')}`
      });
    }

    // Técnico sin acceso al sistema: no tiene email ni contraseña, y su rol
    // solo puede ser 'technician' (ver diseño en User.js / user.routes.js).
    const grantsAccess = has_system_access !== false;

    if (!grantsAccess && role && role !== 'technician') {
      return res.status(400).json({
        success: false,
        message: 'Un usuario sin acceso al sistema solo puede tener el rol Técnico',
      });
    }

    let hashedPassword = null;

    if (grantsAccess) {
      // Verificar si el email ya existe — el email es único a nivel global
      // (constraint de BD sobre toda la tabla users, no por tenant), así que
      // el chequeo previo no puede ir scoped al tenant actual: si el email ya
      // está en uso por OTRO tenant, un findOne con addTenantScope no lo ve, y
      // el User.create de más abajo revienta con SequelizeUniqueConstraintError
      // sin que el usuario reciba ningún mensaje claro.
      // Si la persona ya trabaja en otra empresa, no se crea otra cuenta: se
      // vincula (POST /users/link), conservando su contraseña.
      const st = await identity.emailStatusForTenant(email, req.tenant_id);
      if (st.status === 'linkable') {
        return res.status(409).json({
          success: false,
          code: 'EMAIL_LINKABLE',
          message: 'Este correo ya tiene una cuenta en Pitbox. Puedes vincularla a tu empresa: la persona entra con su misma contraseña.',
        });
      }
      if (st.status === 'member') {
        return res.status(409).json({
          success: false,
          code: 'ALREADY_MEMBER',
          message: st.user.is_active
            ? 'Esta persona ya es usuario de tu empresa'
            : 'Esta persona ya es usuario de tu empresa pero está inactiva: actívala desde la lista',
        });
      }
      if (st.status !== 'new') {
        return res.status(409).json({
          success: false,
          message: 'El email ya está registrado',
        });
      }

      // Hash de la contraseña
      hashedPassword = await bcrypt.hash(password, 12);
    }

    // Crear usuario con tenant_id
    let userData = {
      email: grantsAccess ? email : null,
      password_hash: grantsAccess ? hashedPassword : null,
      role: grantsAccess ? (role || 'user') : 'technician',
      first_name,
      last_name,
      phone,
      cedula: cedula || null,
      has_system_access: grantsAccess,
      is_active: true,
    };

    userData = addTenantData(userData, req);

    const user = await User.create(userData);

    const userResponse = user.toJSON();
    delete userResponse.password_hash;

    res.status(201).json({
      success: true,
      message: 'Usuario creado exitosamente',
      data: { user: userResponse },
    });
  } catch (error) {
    // Red de seguridad ante condición de carrera del findOne de arriba
    // (dos creaciones concurrentes con el mismo email).
    if (error.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({
        success: false,
        message: 'El email ya está registrado',
      });
    }
    console.error('Error creando usuario:', error);
    res.status(500).json({
      success: false,
      message: 'Error al crear usuario',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// ── Personas en varias empresas (contadores, auxiliares) ──────────────────────
// Ver services/auth/identity.service.js.

// GET /users/email-status?email=  -- antes de crear: ¿el correo ya es de
// alguien? (new | member | linkable | unavailable). No dice en qué otras
// empresas está la persona.
const getEmailStatus = async (req, res) => {
  try {
    const email = String(req.query.email || '').trim();
    if (!email) return res.status(400).json({ success: false, message: 'El email es requerido' });
    const st = await identity.emailStatusForTenant(email, req.tenant_id);
    const status = st.status === 'platform' ? 'unavailable' : st.status;
    res.json({
      success: true,
      data: {
        status,
        is_active: st.status === 'member' ? st.user.is_active : undefined,
      },
    });
  } catch (error) {
    console.error('Error consultando email:', error);
    res.status(500).json({ success: false, message: 'Error al consultar el email' });
  }
};

// POST /users/link { email, role }  -- agrega a la empresa a alguien que ya
// tiene cuenta en Pitbox (otra empresa). Entra con su misma contraseña; se le
// avisa por correo.
const linkUser = async (req, res) => {
  try {
    const email = String(req.body.email || '').trim();
    const role = req.body.role;
    const validRoles = ['admin', 'manager', 'seller', 'warehouse_keeper', 'inventory_lead', 'accountant', 'accounting_assistant', 'user', 'viewer', 'technician'];
    if (!email) return res.status(400).json({ success: false, message: 'El email es requerido' });
    if (!validRoles.includes(role)) {
      return res.status(400).json({ success: false, message: 'Selecciona un rol válido' });
    }
    if (!req.tenant_id) return res.status(400).json({ success: false, message: 'Empresa no encontrada' });

    const user = await identity.linkExistingUser({ email, tenantId: req.tenant_id, role });

    // Sede principal por defecto (el admin la ajusta después en Sedes).
    await identity.assignMainBranch(user);

    setImmediate(() => audit({
      tenant_id: req.tenant_id, user_id: req.user.id, action: 'LINK_USER', entity: 'user', entity_id: user.id,
      changes: { email: user.email, role }, req,
    }));
    setImmediate(() => notifyLinked(user, req.tenant_id, req.user.id).catch((e) => console.warn('[link-user] correo:', e.message)));

    const userResponse = user.toJSON();
    delete userResponse.password_hash;
    res.status(201).json({
      success: true,
      message: `${user.first_name} ${user.last_name} quedó vinculado a tu empresa. Entra con su mismo correo y contraseña.`,
      data: { user: userResponse },
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    if (error.name === 'SequelizeUniqueConstraintError') {
      // Puede ser que ya esté (dos clics a la vez) o que la BD aún tenga el
      // correo único global (migraciones 2026111802/03 sin aplicar).
      const st = await identity.emailStatusForTenant(req.body.email, req.tenant_id).catch(() => null);
      if (st?.status === 'member') {
        return res.status(409).json({ success: false, code: 'ALREADY_MEMBER', message: 'Esta persona ya es usuario de tu empresa' });
      }
      console.error('Error vinculando usuario (restricción única):', error.parent?.constraint || error.message);
      return res.status(500).json({
        success: false,
        code: 'EMAIL_UNIQUE_CONSTRAINT',
        message: 'No se pudo vincular: la base de datos todavía exige un correo único por persona. Avísale a soporte de Pitbox.',
      });
    }
    console.error('Error vinculando usuario:', error);
    res.status(500).json({ success: false, message: 'Error al vincular el usuario' });
  }
};

const ROLE_LABELS = {
  admin: 'Administrador', manager: 'Gerente', seller: 'Vendedor', warehouse_keeper: 'Bodeguero',
  inventory_lead: 'Líder de inventario', accountant: 'Contador', accounting_assistant: 'Auxiliar contable', user: 'Usuario', viewer: 'Consulta', technician: 'Técnico',
};

async function notifyLinked(user, tenantId, byUserId) {
  const Tenant = require('../models/auth/Tenant');
  const { sendEmail } = require('../services/emailService');
  const [tenant, byUser] = await Promise.all([
    Tenant.findByPk(tenantId, { attributes: ['company_name'] }),
    User.findByPk(byUserId, { attributes: ['first_name', 'last_name', 'email'] }),
  ]);
  const company = tenant?.company_name || 'una empresa';
  const by = [byUser?.first_name, byUser?.last_name].filter(Boolean).join(' ') || byUser?.email || 'un administrador';
  const url = process.env.FRONTEND_URL || 'http://localhost:5173';
  const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  await sendEmail({
    to: user.email,
    subject: `Te agregaron a ${company} en Pitbox`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h2 style="color: #CF3A0B;">Ahora también trabajas en ${esc(company)}</h2>
        <p>Hola <strong>${esc(user.first_name)}</strong>,</p>
        <p>${esc(by)} te agregó a <strong>${esc(company)}</strong> en Pitbox con el rol <strong>${esc(ROLE_LABELS[user.role] || user.role)}</strong>.</p>
        <p>Entra con tu mismo correo y contraseña. Al iniciar sesión podrás elegir la empresa, y desde el menú de tu usuario cambiar de empresa sin cerrar sesión.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${url}/login" style="background: #CF3A0B; color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Entrar a Pitbox</a>
        </div>
        <p style="color: #6b7280; font-size: 14px;">Si no reconoces a esta empresa, avísale a su administrador o a soporte de Pitbox.</p>
      </div>
    `,
  });
}

// Crear cliente (simplificado)
const createClient = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        errors: errors.array(),
      });
    }

    const {
      email,
      first_name,
      last_name,
      identification_type,
      identification_number,
      phone,
      address,
      stratum,
    } = req.body;

    // Verificar si el email ya existe — email único a nivel global, ver
    // nota en createUser sobre por qué este chequeo no puede ir scoped al tenant.
    const existingUser = await User.findOne({ where: { email } });
    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: 'El email ya está registrado',
      });
    }

    // Generar contraseña temporal
    const tempPassword = Math.random().toString(36).slice(-8);
    // ✅ FIX: Hashear la contraseña temporal antes de guardarla en la BD
    const hashedTempPassword = await bcrypt.hash(tempPassword, 12);

    // Crear cliente con tenant_id
    let userData = {
      email,
      password_hash: hashedTempPassword, // ✅ FIX: guardar hash, no texto plano
      role: 'cliente',
      first_name,
      last_name,
      identification_type,
      identification_number,
      phone,
      address,
      stratum,
      is_active: true,
      created_by: req.user.id,
    };

    userData = addTenantData(userData, req);

    const user = await User.create(userData);

    const userResponse = user.toJSON();
    delete userResponse.password_hash;

    res.status(201).json({
      success: true,
      message: 'Cliente creado exitosamente',
      data: { user: userResponse, tempPassword },
    });
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({
        success: false,
        message: 'El email ya está registrado',
      });
    }
    console.error('Error creando cliente:', error);
    res.status(500).json({
      success: false,
      message: 'Error al crear cliente',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Actualizar usuario
const updateUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { first_name, last_name, phone, address, stratum, cedula, is_active, role, password, email, has_system_access } =
      req.body;

    let where = { id };
    where = addTenantScope(where, req);

    const user = await User.findOne({ where });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado',
      });
    }

    // Validar ownership
    if (!validateTenantOwnership(user, req)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permiso para actualizar este usuario',
      });
    }

    const updateData = {
      first_name,
      last_name,
      phone,
      address,
      stratum,
    };

    if (password) {
      if (!['admin', 'super_admin'].includes(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'No tienes permiso para cambiar la contraseña de este usuario',
        });
      }
      if (password.length < 8) {
        return res.status(400).json({
          success: false,
          message: 'La contraseña debe tener al menos 8 caracteres',
        });
      }
      // Quien también trabaja en otras empresas usa UNA contraseña para
      // todas: fijársela desde aquí sería entrar a esas empresas.
      if (user.has_system_access && await identity.hasOtherAccounts(user)) {
        return res.status(403).json({
          success: false,
          code: 'SHARED_IDENTITY',
          message: 'Esta persona también trabaja en otras empresas: solo ella puede cambiar su contraseña (Mi Perfil o ¿Olvidaste tu contraseña?).',
        });
      }
      updateData.password_hash = await bcrypt.hash(password, 12);
    }

    if (cedula !== undefined) {
      updateData.cedula = cedula;
    }

    // Habilitar/revocar acceso al sistema (solo admin/super_admin) — un
    // técnico sin acceso puede "habilitarse" (recibe email + password) y un
    // usuario con acceso puede revocársele (queda sin password_hash).
    if (['admin', 'super_admin'].includes(req.user.role) && has_system_access !== undefined) {
      if (has_system_access === true && !user.has_system_access) {
        if (!email || !password) {
          return res.status(400).json({
            success: false,
            message: 'Para habilitar el acceso se requiere email y contraseña',
          });
        }
        if (password.length < 8) {
          return res.status(400).json({
            success: false,
            message: 'La contraseña debe tener al menos 8 caracteres',
          });
        }
        // Email único a nivel global (ver nota en createUser).
        const existingUser = await User.findOne({ where: { email: String(email).toLowerCase().trim() } });
        if (existingUser && existingUser.id !== user.id) {
          return res.status(409).json({
            success: false,
            message: 'El email ya está registrado',
          });
        }
        updateData.email = email;
        updateData.password_hash = await bcrypt.hash(password, 12);
        updateData.has_system_access = true;
      } else if (has_system_access === false && user.has_system_access) {
        // Revocar acceso: anula el hash de contraseña. Los tokens ya
        // emitidos siguen vigentes hasta que expiren (24h, limitación de
        // authMiddleware que solo valida el JWT, no consulta la BD).
        updateData.password_hash = null;
        updateData.has_system_access = false;
      }
    }

    // Corregir el correo de alguien que ya entra al sistema. El correo es su
    // usuario de ingreso en todas sus empresas, así que se cambia en todas;
    // por eso, si también trabaja en otras empresas, solo lo hace soporte de
    // Pitbox (un admin de una empresa no puede cambiar cómo entra a las demás).
    let newEmail = null;
    const wantsEmail = email !== undefined && email !== null && String(email).trim() !== ''
      && updateData.email === undefined && user.has_system_access
      && String(email).toLowerCase().trim() !== String(user.email || '').toLowerCase();
    if (wantsEmail) {
      if (!['admin', 'super_admin'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'No tienes permiso para cambiar el correo de este usuario' });
      }
      if (req.user.role !== 'super_admin' && await identity.hasOtherAccounts(user)) {
        return res.status(403).json({
          success: false,
          code: 'SHARED_IDENTITY',
          message: 'Esta persona también trabaja en otras empresas: el cambio de correo lo hace soporte de Pitbox.',
        });
      }
      newEmail = String(email).toLowerCase().trim();
    }

    if (['admin', 'super_admin'].includes(req.user.role)) {
      if (is_active !== undefined) {
        updateData.is_active = is_active;
      }
      if (role) {
        const validRoles = ['admin', 'manager', 'seller', 'warehouse_keeper', 'inventory_lead', 'accountant', 'accounting_assistant', 'user', 'viewer', 'technician'];
        if (!validRoles.includes(role)) {
          return res.status(400).json({ success: false, message: `Rol inválido: ${role}` });
        }
        const willHaveAccess = updateData.has_system_access !== undefined
          ? updateData.has_system_access
          : user.has_system_access;
        if (!willHaveAccess && role !== 'technician') {
          return res.status(400).json({
            success: false,
            message: 'Un usuario sin acceso al sistema solo puede tener el rol Técnico',
          });
        }
        updateData.role = role;
      }
    }

    const oldEmail = user.email;
    await User.sequelize.transaction(async (transaction) => {
      if (newEmail) {
        updateData.email = await identity.changeIdentityEmail(user, newEmail, { transaction });
      }
      await user.update(updateData, { transaction });
    });

    if (newEmail) {
      setImmediate(() => audit({
        tenant_id: req.tenant_id || user.tenant_id, user_id: req.user.id, action: 'CHANGE_USER_EMAIL', entity: 'user', entity_id: user.id,
        changes: { from: oldEmail, to: user.email }, req,
      }));
    }

    const userResponse = user.toJSON();
    delete userResponse.password_hash;

    res.status(200).json({
      success: true,
      message: 'Usuario actualizado exitosamente',
      data: { user: userResponse },
    });
  } catch (error) {
    // Red de seguridad ante condición de carrera del findOne de arriba
    // (dos "habilitar acceso" concurrentes con el mismo email).
    if (error.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({
        success: false,
        message: 'El email ya está registrado',
      });
    }
    if (error.status) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    console.error('Error actualizando usuario:', error);
    res.status(500).json({
      success: false,
      message: 'Error al actualizar usuario',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Activar/desactivar usuario
const toggleUserStatus = async (req, res) => {
  try {
    const { id } = req.params;

    let where = { id };
    where = addTenantScope(where, req);

    const user = await User.findOne({ where });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado',
      });
    }

    // Validar ownership
    if (!validateTenantOwnership(user, req)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permiso para modificar este usuario',
      });
    }

    // No permitir desactivar el propio usuario
    if (req.user.id === id) {
      return res.status(400).json({
        success: false,
        message: 'No puedes desactivarte a ti mismo',
      });
    }

    const newStatus = !user.is_active;
    await user.update({ is_active: newStatus });

    res.status(200).json({
      success: true,
      message: `Usuario ${newStatus ? 'activado' : 'desactivado'} exitosamente`,
      data: { user: { id: user.id, is_active: newStatus } },
    });
  } catch (error) {
    console.error('Error cambiando estado:', error);
    res.status(500).json({
      success: false,
      message: 'Error al cambiar estado del usuario',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Actualizar configuración de auto-generación de facturas
const updateAutoInvoiceConfig = async (req, res) => {
  try {
    const { id } = req.params;
    const { auto_generate_invoice } = req.body;

    let where = { id };
    where = addTenantScope(where, req);

    const user = await User.findOne({ where });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado',
      });
    }

    // Validar ownership
    if (!validateTenantOwnership(user, req)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permiso para modificar este usuario',
      });
    }

    await user.update({ auto_generate_invoice });

    res.status(200).json({
      success: true,
      message: 'Configuración actualizada exitosamente',
      data: {
        user_id: user.id,
        auto_generate_invoice: user.auto_generate_invoice,
      },
    });
  } catch (error) {
    console.error('Error actualizando configuración:', error);
    res.status(500).json({
      success: false,
      message: 'Error al actualizar configuración',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Eliminar usuario (admin) - Soft delete
const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;

    let where = { id };
    where = addTenantScope(where, req);

    const user = await User.findOne({ where });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado',
      });
    }

    // Validar ownership
    if (!validateTenantOwnership(user, req)) {
      return res.status(403).json({
        success: false,
        message: 'No tienes permiso para eliminar este usuario',
      });
    }

    // No permitir eliminar el propio usuario admin
    if (req.user.id === id) {
      return res.status(400).json({
        success: false,
        message: 'No puedes eliminarte a ti mismo',
      });
    }

    // Es un hard delete: si el usuario tiene historial como técnico (OT,
    // ventas, comisiones), borrarlo le quitaría la atribución a esos
    // registros (technician_id es ON DELETE SET NULL, y las comisiones ni
    // siquiera eso). Se rechaza y se sugiere desactivar en su lugar.
    const { WorkOrder, Sale, CommissionSettlement } = require('../models');
    const [workOrderCount, saleCount, commissionCount] = await Promise.all([
      WorkOrder.count({ where: { technician_id: id } }),
      Sale.count({ where: { technician_id: id } }),
      CommissionSettlement.count({ where: { technician_id: id } }),
    ]);

    if (workOrderCount > 0 || saleCount > 0 || commissionCount > 0) {
      return res.status(409).json({
        success: false,
        message: 'No se puede eliminar: este usuario tiene órdenes de trabajo, ventas o comisiones asociadas. Desactívalo en su lugar.',
      });
    }

    // Hard delete — eliminar permanentemente de la BD
    await user.destroy();

    res.status(200).json({
      success: true,
      message: 'Usuario eliminado exitosamente',
    });
  } catch (error) {
    console.error('Error eliminando usuario:', error);
    res.status(500).json({
      success: false,
      message: 'Error al eliminar usuario',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

// Obtener estado de límites del tenant actual
const getLimitsStatus = async (req, res) => {
  try {
    const tenantId = req.tenant_id;

    if (!tenantId) {
      return res.status(400).json({
        success: false,
        message: 'Tenant ID no encontrado',
      });
    }

    // Obtener tenant
    const Tenant = require('../models/Tenant');
    const tenant = await Tenant.findByPk(tenantId);

    if (!tenant) {
      return res.status(404).json({
        success: false,
        message: 'Tenant no encontrado',
      });
    }

    // Obtener configuración de planes
    const { PLANS } = require('../middleware/checkLimits');
    const plan = PLANS[tenant.plan];

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Plan no encontrado',
      });
    }

    // Contar usuarios (admin + manager + seller + warehouse_keeper + user + viewer) - usando addTenantScope
    // Técnicos sin acceso al sistema no cuentan para el límite del plan (D2).
    let usersWhere = {
      role: { [Op.in]: ['admin', 'manager', 'seller', 'warehouse_keeper', 'inventory_lead', 'accountant', 'accounting_assistant', 'user', 'viewer', 'technician'] },
      is_active: true,
      has_system_access: true,
    };
    usersWhere = addTenantScope(usersWhere, req);

    const currentUsers = await User.count({ where: usersWhere });

    // Contar clientes - usando addTenantScope
    let clientsWhere = {
      role: 'cliente',
      is_active: true,
    };
    clientsWhere = addTenantScope(clientsWhere, req);

    const currentClients = await User.count({ where: clientsWhere });

    // Contar facturas del mes actual
    const Invoice = require('../models/Invoice');
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    let invoicesWhere = {
      created_at: { [Op.gte]: startOfMonth },
    };
    invoicesWhere = addTenantScope(invoicesWhere, req);

    const currentInvoices = await Invoice.count({ where: invoicesWhere });

    // Calcular límites
    const limits = {
      users: {
        current: currentUsers,
        max: plan.max_users === -1 ? 'unlimited' : plan.max_users,
        percentage:
          plan.max_users === -1
            ? 0
            : Math.round((currentUsers / plan.max_users) * 100),
        exceeded: plan.max_users !== -1 && currentUsers >= plan.max_users,
        warning: plan.max_users !== -1 && currentUsers >= plan.max_users * 0.9,
      },
      clients: {
        current: currentClients,
        max: plan.max_clients === -1 ? 'unlimited' : plan.max_clients,
        percentage:
          plan.max_clients === -1
            ? 0
            : Math.round((currentClients / plan.max_clients) * 100),
        exceeded: plan.max_clients !== -1 && currentClients >= plan.max_clients,
        warning:
          plan.max_clients !== -1 && currentClients >= plan.max_clients * 0.9,
      },
      invoices: {
        current: currentInvoices,
        max:
          plan.max_invoices_per_month === -1
            ? 'unlimited'
            : plan.max_invoices_per_month,
        percentage:
          plan.max_invoices_per_month === -1
            ? 0
            : Math.round((currentInvoices / plan.max_invoices_per_month) * 100),
        exceeded:
          plan.max_invoices_per_month !== -1 &&
          currentInvoices >= plan.max_invoices_per_month,
        warning:
          plan.max_invoices_per_month !== -1 &&
          currentInvoices >= plan.max_invoices_per_month * 0.9,
      },
      plan: {
        name: plan.name,
        code: tenant.plan,
        price: plan.price,
      },
    };

    res.status(200).json({
      success: true,
      data: limits,
    });
  } catch (error) {
    console.error('❌ [LIMITS] Error obteniendo límites:', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener límites',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message,
    });
  }
};

module.exports = {
  getEmailStatus,
  linkUser,
  getAllUsers,
  getUserById,
  getProfile,
  updateProfile,
  changePassword,
  createUser,
  createClient,
  updateUser,
  toggleUserStatus,
  updateAutoInvoiceConfig,
  deleteUser,
  getLimitsStatus,
};