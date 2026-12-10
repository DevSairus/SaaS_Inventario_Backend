const { Op } = require('sequelize');
const { billingCustomerId, billingCustomer, billedToWhere } = require('../services/workshop/workOrderBilling');

describe('workOrderBilling', () => {
  const owner = { id: 'owner' };
  const driver = { id: 'driver' };

  it('factura al propietario si no hay conductor', () => {
    const order = { customer_id: 'owner', driver_customer_id: null, customer: owner, driver: null };
    expect(billingCustomerId(order)).toBe('owner');
    expect(billingCustomer(order)).toBe(owner);
  });

  it('factura al conductor si es distinto al propietario', () => {
    const order = { customer_id: 'owner', driver_customer_id: 'driver', customer: owner, driver };
    expect(billingCustomerId(order)).toBe('driver');
    expect(billingCustomer(order)).toBe(driver);
  });

  it('sin cliente ni conductor devuelve null', () => {
    expect(billingCustomerId({})).toBeNull();
    expect(billingCustomerId(null)).toBeNull();
  });

  it('where: OT del conductor o del propietario sin conductor', () => {
    expect(billedToWhere('c1')).toEqual({
      [Op.or]: [
        { driver_customer_id: 'c1' },
        { driver_customer_id: null, customer_id: 'c1' },
      ],
    });
  });
});
