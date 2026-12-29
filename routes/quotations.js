const express = require('express');
const {
  retrieveQuotations,
  enrichedQuotation,
  createQuotation,
  createQuotationRevision,
  updateQuotation,
  deleteQuotation,
  sendQuotation,
  generateQuotationDocument,
} = require('../controller/quotations');
const {
  checkNegotiation,
  createNegotiation,
} = require('../services/negotiationService');
const { checkHandoverEligibility } = require('../services/handoverService');
const { optionalUser, requireRoles } = require('../middleware/auth');

const router = express.Router();
router.use(requireRoles('admin', 'sales_head', 'sales_engineer', 'salesperson', 'presales', 'estimation_head', 'estimation_manager', 'estimation_engineer'));
const quotationWriteAccess = requireRoles('admin', 'sales_engineer', 'salesperson', 'presales', 'estimation_head', 'estimation_manager', 'estimation_engineer');


function currentUser(req) {
  return optionalUser(req);
}

function handleError(res, message, error) {
  console.error(`${message}:`, error);
  res.status(error.statusCode || (error.code === '23505' ? 409 : 500)).json({
    error: error.statusCode ? error.message : error.code === '23505' ? 'Quotation number already exists' : message,
  });
}

router.get('/', async (req, res) => {
  try {
    res.json(await retrieveQuotations(currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to retrieve quotations', error);
  }
});

router.get('/:id', async (req, res) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) return res.sendStatus(404);
  try {
    const quotation = await enrichedQuotation(req.params.id, currentUser(req));
    if (!quotation) return res.status(404).json({ error: 'Quotation not found.' });
    res.json(quotation);
  } catch (error) {
    handleError(res, 'Unable to retrieve quotation', error);
  }
});

router.post('/create-quotation', quotationWriteAccess, async (req, res) => {
  try {
    res.status(201).json(await createQuotation(req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to create quotation', error);
  }
});

router.post('/:id/revisions', quotationWriteAccess, async (req, res) => {
  try {
    res.status(201).json(await createQuotationRevision(req.params.id, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to create quotation revision', error);
  }
});

router.get('/:id/pdf', async (req, res) => {
  try {
    const { filename, pdf } = await generateQuotationDocument(req.params.id, currentUser(req));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdf);
  } catch (error) {
    handleError(res, 'Unable to generate quotation PDF', error);
  }
});

router.get('/:id/handover-eligibility', async (req, res) => {
  try {
    res.json(await checkHandoverEligibility({
      quotationId: req.params.id,
      user: currentUser(req),
    }));
  } catch (error) {
    handleError(res, 'Unable to check handover eligibility', error);
  }
});

router.post('/:quotationId/negotiations/check', async (req, res) => {
  try {
    res.json(await checkNegotiation(req.params.quotationId, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to check negotiation authority', error);
  }
});

router.post('/:quotationId/negotiations', quotationWriteAccess, async (req, res) => {
  try {
    res.status(201).json(await createNegotiation(req.params.quotationId, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to create negotiation', error);
  }
});

router.put('/update-quotation/:id', quotationWriteAccess, async (req, res) => {
  try {
    const quotation = await updateQuotation(req.params.id, req.body, currentUser(req));
    if (!quotation) return res.status(404).json({ error: 'Draft quotation not found' });
    res.json(quotation);
  } catch (error) {
    handleError(res, 'Unable to update quotation', error);
  }
});

router.delete('/delete-quotation/:id', quotationWriteAccess, async (req, res) => {
  try {
    const quotation = await deleteQuotation(req.params.id, currentUser(req));
    if (!quotation) return res.status(404).json({ error: 'Draft quotation not found' });
    res.json({ id: quotation.id, message: 'Quotation deleted successfully' });
  } catch (error) {
    handleError(res, 'Unable to delete quotation', error);
  }
});

router.post('/send-quotation/:id', quotationWriteAccess, async (req, res) => {
  try {
    res.json(await sendQuotation(req.params.id, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to mark quotation email as sent', error);
  }
});

module.exports = router;
