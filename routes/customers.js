const access = require('../services/accessControlService');
const express = require('express');
const {
  retrieveCustomers,
  searchCustomers,
  addCustomerContact,
  quickCreateCustomer,
  createCustomer,
  updateCustomer,
  deleteCustomer,
  renewAmc,
  convertLeadToCustomer,
} = require('../controller/customers');
const { optionalUser, requireRoles } = require('../middleware/auth');

const router = express.Router();
const SALES_ROLES = ['admin', 'sales_head', 'sales_engineer', 'salesperson', 'presales'];
const customerReadWriteAccess = requireRoles(...SALES_ROLES);
const customerLifecycleAccess = requireRoles(...SALES_ROLES);


function currentUser(req) {
  return optionalUser(req);
}

function handleError(res, message, error) {
  console.error(`${message}:`, error);
  res.status(error.statusCode || (error.code === '23505' ? 409 : 500)).json({
    error: error.statusCode ? error.message : error.code === '23505' ? 'Customer already exists for this lead' : message,
  });
}

router.get('/', customerReadWriteAccess, async (req, res) => {
  try {
    res.json(await retrieveCustomers(currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to retrieve customers', error);
  }
});

router.get('/lookup', customerReadWriteAccess, async (req, res) => {
  try {
    res.json(await searchCustomers(req.query.q, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to search customers', error);
  }
});

router.post('/:id/contacts', customerReadWriteAccess, access.requirePermission('leads.assign'), async (req, res) => {
  try {
    res.status(201).json(await addCustomerContact(req.params.id, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to add contact', error);
  }
});

router.post('/quick-create', customerLifecycleAccess, async (req, res) => {
  try {
    res.status(201).json(await quickCreateCustomer(req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to create company', error);
  }
});

router.post('/create-customer', customerLifecycleAccess, async (req, res) => {
  try {
    res.status(201).json(await createCustomer(req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to create customer', error);
  }
});

router.put('/update-customer/:id', customerReadWriteAccess, async (req, res) => {
  try {
    const customer = await updateCustomer(req.params.id, req.body, currentUser(req));
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json(customer);
  } catch (error) {
    handleError(res, 'Unable to update customer', error);
  }
});

router.delete('/delete-customer/:id', customerLifecycleAccess, async (req, res) => {
  try {
    const customer = await deleteCustomer(req.params.id, currentUser(req));
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json({ id: customer.id, message: 'Customer deleted successfully' });
  } catch (error) {
    handleError(res, 'Unable to delete customer', error);
  }
});

router.post('/renew-amc/:id', customerLifecycleAccess, async (req, res) => {
  try {
    const customer = await renewAmc(req.params.id, currentUser(req));
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json(customer);
  } catch (error) {
    handleError(res, 'Unable to renew AMC', error);
  }
});

router.post('/from-lead/:leadId', customerLifecycleAccess, async (req, res) => {
  try {
    const result = await convertLeadToCustomer(req.params.leadId, currentUser(req));
    res.status(result.created ? 201 : 200).json({
      ...result.customer,
      created: result.created,
      message: result.created ? 'Customer created from lead' : 'Lead already has a customer account',
    });
  } catch (error) {
    handleError(res, 'Unable to convert lead to customer', error);
  }
});

module.exports = router;
