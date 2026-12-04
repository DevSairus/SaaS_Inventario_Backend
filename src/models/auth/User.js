// backend/src/models/auth/User.js
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const User = sequelize.define('User', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true
  },
  tenant_id: {
    type: DataTypes.UUID,
    allowNull: true,
    references: {
      model: 'tenants',
      key: 'id'
    }
  },
  email: {
    // Nullable: un técnico con has_system_access = false no tiene email
    // (nunca inicia sesión). Ver validador de modelo más abajo.
    // Único por empresa (lower(email), tenant_id), no en toda la tabla: una
    // persona en varias empresas tiene una fila en cada una con el mismo
    // identity_id (migración 2026111802, services/auth/identity.service.js).
    type: DataTypes.STRING,
    allowNull: true,
    validate: {
      isEmail: true
    }
  },
  password_hash: {
    // Nullable por el mismo motivo que email (ver has_system_access).
    type: DataTypes.STRING,
    allowNull: true
  },
  has_system_access: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: true,
    comment: 'false = técnico solo para asignación de trabajos (sin login, sin email/password_hash)'
  },
  first_name: {
    type: DataTypes.STRING,
    allowNull: false
  },
  last_name: {
    type: DataTypes.STRING,
    allowNull: false
  },
  role: {
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: 'user',
    validate: {
      isIn: [[
        'super_admin',
        'admin',
        'manager',
        'seller',
        'warehouse_keeper', 'inventory_lead',
        'accountant',
        'accounting_assistant',
        'user',
        'viewer',
        'technician',
        'support'
      ]]
    }
  },
  phone: {
    type: DataTypes.STRING,
    allowNull: true
  },
  // Documento/cédula -- no todos los usuarios lo tienen cargado (se pide
  // la primera vez que hace falta, ej. al vincular como técnico/asesor
  // ante la Ensambladora, ver ensambladora/tecnicos.controller.js).
  cedula: {
    type: DataTypes.STRING,
    allowNull: true
  },
  is_active: {
    type: DataTypes.BOOLEAN,
    defaultValue: true
  },
  // Solo para usuarios de plataforma (tenant_id null). Ver migración
  // 2026101401-platform-owner-and-tenant-scope.js y middleware/platformScope.js.
  is_owner: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false
  },
  all_tenants_access: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: true
  },
  // Persona dueña de la fila: todas sus filas (una por empresa) comparten
  // identity_id y contraseña. Lo fija el hook beforeCreate (= id) salvo al
  // vincular a alguien que ya existe. Ver services/auth/identity.service.js.
  identity_id: {
    type: DataTypes.UUID,
    allowNull: true
  },
  last_login: {
    type: DataTypes.DATE,
    allowNull: true
  },
  wa_workspace_prefs: {
    type: DataTypes.JSONB,
    allowNull: true,
    comment: 'Toggles visuales del workspace WhatsApp (funciones plus del asesor)',
  },
  created_at: {
    type: DataTypes.DATE,
    defaultValue: DataTypes.NOW
  },
  updated_at: {
    type: DataTypes.DATE,
    defaultValue: DataTypes.NOW
  }
}, {
  tableName: 'users',
  timestamps: true,
  underscored: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  hooks: {
    beforeCreate(user) {
      if (!user.identity_id) user.identity_id = user.id;
    },
    beforeValidate(user) {
      if (user.email) {
        user.email = String(user.email).toLowerCase().trim();
      }
    }
  },
  validate: {
    // Si el usuario tiene acceso al sistema, email y password_hash son
    // obligatorios (login los necesita). Un técnico sin acceso
    // (has_system_access = false) puede tener ambos en null.
    accessRequiresCredentials() {
      if (this.has_system_access) {
        if (!this.email) {
          throw new Error('El email es requerido cuando el usuario tiene acceso al sistema');
        }
        if (!this.password_hash) {
          throw new Error('La contraseña es requerida cuando el usuario tiene acceso al sistema');
        }
      } else if (this.role !== 'technician') {
        throw new Error('Un usuario sin acceso al sistema solo puede tener el rol technician');
      }
    }
  }
});

module.exports = User; 