const access = require('../services/accessControlService');
const express = require('express');
const {
  retrieveLead, retrieveLeads,
  retrieveLeadActivities,
  createLeadActivity,
  retrieveLeadFollowups,
  createLeadFollowup,
  updateLeadFollowup,
  completeLeadFollowup,
  cancelLeadFollowup,
  createLead,
  updateLead,
  setLeadWorkflowState,
  deleteLead,
  acceptProposal,
} = require('../controller/leads');
const { optionalUser, requireRoles } = require('../middleware/auth');
const { lookupPincode, listDistrictsForState, listCitiesForDistrict } = require('../services/postalService');

const router = express.Router();
const SALES_ROLES = ['admin', 'sales_head', 'sales_engineer', 'salesperson', 'presales'];
const requireSalesRole = requireRoles(...SALES_ROLES);

router.use(requireSalesRole);


function currentUser(req) {
  return optionalUser(req);
}

function handleActivityError(res, message, error) {
  const status = error.statusCode || 500;
  if (status >= 500) console.error(`${message}:`, error);
  res.status(status).json({ error: error.statusCode ? error.message : message });
}

router.get('/assignable-users', async (req, res) => {
  res.json(await access.assignable(req.user, 'leads.assign'));
});

router.post('/create-lead', requireSalesRole, async (req, res) => {
  try {
    res.status(201).json(await createLead(req.body, currentUser(req)));
  } catch (error) {
    handleActivityError(res, 'Unable to create lead', error);
  }
});

router.get('/', access.requirePermission('leads.read'), async (req, res) => {
  try {
    res.json(await retrieveLeads(currentUser(req)));
  } catch (error) {
    console.error('Error retrieving leads:', error);
    res.status(500).json({ error: 'Unable to retrieve leads' });
  }
});

router.get('/postal/pincode/:pincode', async (req, res) => {
  try {
    res.json(await lookupPincode(req.params.pincode));
  } catch (error) {
    handleActivityError(res, 'Unable to look up PIN code', error);
  }
});

router.get('/postal/states/:state/districts', async (req, res) => {
  try {
    res.json(await listDistrictsForState(req.params.state));
  } catch (error) {
    handleActivityError(res, 'Unable to retrieve districts', error);
  }
});

router.get('/postal/states/:state/districts/:district/cities', async (req, res) => {
  try {
    res.json(await listCitiesForDistrict(req.params.state, req.params.district));
  } catch (error) {
    handleActivityError(res, 'Unable to retrieve cities', error);
  }
});

router.use(access.requirePermission('leads.read'));

router.get('/:leadId/activities', async (req, res) => {
  try {
    res.json(await retrieveLeadActivities(req.params.leadId, currentUser(req)));
  } catch (error) {
    handleActivityError(res, 'Unable to retrieve lead activity', error);
  }
});

router.post('/:leadId/activities', requireSalesRole, async (req, res) => {
  try {
    res.status(201).json(await createLeadActivity(req.params.leadId, req.body, currentUser(req)));
  } catch (error) {
    handleActivityError(res, 'Unable to create lead activity', error);
  }
});

router.get('/:leadId/followups', async (req, res) => {
  try {
    res.json(await retrieveLeadFollowups(req.params.leadId, currentUser(req)));
  } catch (error) {
    handleActivityError(res, 'Unable to retrieve lead follow-ups', error);
  }
});

router.post('/:leadId/followups', requireSalesRole, async (req, res) => {
  try {
    res.status(201).json(await createLeadFollowup(req.params.leadId, req.body, currentUser(req)));
  } catch (error) {
    handleActivityError(res, 'Unable to create lead follow-up', error);
  }
});

router.put('/:leadId/followups/:followupId', requireSalesRole, async (req, res) => {
  try {
    const followup = await updateLeadFollowup(req.params.leadId, req.params.followupId, req.body, currentUser(req));
    if (!followup) return res.status(404).json({ error: 'Follow-up not found' });
    res.json(followup);
  } catch (error) {
    handleActivityError(res, 'Unable to update lead follow-up', error);
  }
});

router.post('/:leadId/followups/:followupId/complete', requireSalesRole, async (req, res) => {
  try {
    const followup = await completeLeadFollowup(req.params.leadId, req.params.followupId, req.body, currentUser(req));
    if (!followup) return res.status(404).json({ error: 'Follow-up not found' });
    res.json(followup);
  } catch (error) {
    handleActivityError(res, 'Unable to complete lead follow-up', error);
  }
});

router.post('/:leadId/followups/:followupId/cancel', requireSalesRole, async (req, res) => {
  try {
    const followup = await cancelLeadFollowup(req.params.leadId, req.params.followupId, currentUser(req));
    if (!followup) return res.status(404).json({ error: 'Follow-up not found' });
    res.json(followup);
  } catch (error) {
    handleActivityError(res, 'Unable to cancel lead follow-up', error);
  }
});

router.put('/update-lead/:id', requireSalesRole, async (req, res) => {
  try {
    const lead = await updateLead(req.params.id, req.body, currentUser(req));
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.json(lead);
  } catch (error) {
    handleActivityError(res, 'Unable to update lead', error);
  }
});

router.post('/:id/workflow-action', requireSalesRole, async (req, res) => {
  try {
    res.json(await setLeadWorkflowState(req.params.id, req.body, currentUser(req)));
  } catch (error) {
    handleActivityError(res, 'Unable to update lead workflow', error);
  }
});

router.delete('/delete-lead/:id', requireSalesRole, async (req, res) => {
  try {
    const lead = await deleteLead(req.params.id, currentUser(req));
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.json({ id: lead.id, message: 'Lead deleted successfully' });
  } catch (error) {
    handleActivityError(res, 'Unable to delete lead', error);
  }
});

router.post('/accept-proposal/:id', requireSalesRole, async (req, res) => {
  try {
    const lead = await acceptProposal(req.params.id, req.body.quotation, currentUser(req));
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.json({
      ...lead,
      ...(lead.approval_required ? {} : { quotation_delivery: 'sent', message: 'Proposal accepted and quotation marked as sent' }),
    });
  } catch (error) {
    handleActivityError(res, 'Unable to accept proposal', error);
  }
});

router.get('/:id', async (req, res) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) return res.sendStatus(404);
  const record = await retrieveLead(req.params.id, req.user);
  if (!record) return res.status(404).json({ error: 'Record not found.' });
  res.json(record);
});

module.exports = router;
