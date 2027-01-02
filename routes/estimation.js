
const express = require('express');
const {
  approvePoSheet,
  declinePoSheet,
  approveRequest,
  assignRequest,
  createOrUpdateRequestQuotation,
  deleteEstimationRequest,
  deleteFrontsheet,
  discardRequest,
  setEstimationWorkflowState,
  generatePoSheetPdf,
  getUploadedRequestQuotationPdf,
  getPoSheet,
  getVisibleRequest,
  listEstimationRequests,
  listAdditionalPerformance,
  markClientApproved,
  requestRevision,
  reorderTeamPriorities,
  requestSalesRevision,
  reviewSalesRevision,
  savePoEstimation,
  sendUploadedRequestQuotation,
  submitForReview,
  submitLeadToEstimation,
  upsertPoSheet,
  updateEnquiryState,
  uploadRequestQuotationPdf,
} = require('../services/estimationService');
const { optionalUser, requireRoles } = require('../middleware/auth');

const router = express.Router();
router.use(requireRoles('admin', 'sales_head', 'sales_engineer', 'salesperson', 'presales', 'estimation_head', 'estimation_manager', 'estimation_engineer'));
const salesQuotationWriteAccess = requireRoles('admin', 'sales_head', 'sales_engineer', 'salesperson', 'presales');


function currentUser(req) {
  return optionalUser(req);
}

function handleError(res, message, error) {
  console.error(`${message}:`, error);
  res.status(error.statusCode || (error.code === '23505' ? 409 : 500)).json({
    error: error.statusCode ? error.message : error.code === '23505' ? 'This lead already has an active estimation request.' : message,
  });
}

router.get('/', async (req, res) => {
  try {
    const user = currentUser(req);
    const requests = await listEstimationRequests(user);
    if (user.role === 'sales_head' && req.query.performance === '1') {
      return res.json({ requests, additionalPerformance: await listAdditionalPerformance(user) });
    }
    res.json(requests);
  } catch (error) {
    handleError(res, 'Unable to retrieve estimation requests', error);
  }
});

router.post('/priorities', async (req, res) => {
  try {
    res.json(await reorderTeamPriorities(req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to save enquiry priorities', error);
  }
});

router.get('/:id', async (req, res) => {
  try {
    res.json(await getVisibleRequest(req.params.id, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to retrieve estimation request', error);
  }
});

router.delete('/:id', async (req, res) => {
  try {
    res.json(await deleteEstimationRequest(req.params.id, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to delete estimation', error);
  }
});

router.post('/from-lead/:leadId', async (req, res) => {
  try {
    res.status(201).json(await submitLeadToEstimation(req.params.leadId, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to submit lead to estimation', error);
  }
});


router.post('/:id/sales-revision', salesQuotationWriteAccess, async (req, res) => {
  try { res.json(await requestSalesRevision(req.params.id, req.body, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to send quotation back for revision', error); }
});

router.post('/:id/sales-revision/review', async (req, res) => {
  try { res.json(await reviewSalesRevision(req.params.id, req.body, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to review sales revision', error); }
});

router.post('/:id/client-approved', async (req, res) => {
  try { res.json(await markClientApproved(req.params.id, req.body, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to mark client approval', error); }
});

router.post('/:id/discard', async (req, res) => {
  try { res.json(await discardRequest(req.params.id, req.body, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to discard estimation request', error); }
});

router.post('/:id/workflow-action', async (req, res) => {
  try { res.json(await setEstimationWorkflowState(req.params.id, req.body, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to update estimation workflow', error); }
});

router.delete('/:id/po/:sheetId', async (req, res) => {
  try { res.json(await deleteFrontsheet(req.params.id, req.params.sheetId, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to delete frontsheet', error); }
});

router.post('/:id/po/sales', async (req, res) => {
  try { res.json(await upsertPoSheet(req.params.id, currentUser(req), req.body)); }
  catch (error) { handleError(res, 'Unable to submit PO sales sheet', error); }
});

router.post('/:id/po/estimation', async (req, res) => {
  try { res.json(await savePoEstimation(req.params.id, req.body, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to save PO estimation section', error); }
});

router.post('/:id/po/approve', async (req, res) => {
  try { res.json(await approvePoSheet(req.params.id, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to approve PO sheet', error); }
});

router.post('/:id/po/decline', async (req, res) => {
  try { res.json(await declinePoSheet(req.params.id, req.body, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to decline Frontsheet approval', error); }
});

router.get('/:id/po', async (req, res) => {
  try { res.json(await getPoSheet(req.params.id, currentUser(req))); }
  catch (error) { handleError(res, 'Unable to retrieve PO sheet', error); }
});

router.get('/:id/po/pdf', async (req, res) => {
  try {
    const { filename, pdf, template } = await generatePoSheetPdf(req.params.id, currentUser(req));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('X-PO-Template-Version', template);
    res.send(Buffer.from(pdf));
  } catch (error) { handleError(res, 'Unable to generate Front sheet PDF', error); }
});

router.post('/:id/assign', async (req, res) => {
  try {
    res.json(await assignRequest(req.params.id, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to assign estimation request', error);
  }
});

router.patch('/:id/enquiry-state', async (req, res) => {
  try {
    res.json(await updateEnquiryState(req.params.id, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to update enquiry state', error);
  }
});

router.post('/:id/quotation', async (req, res) => {
  try {
    res.json(await createOrUpdateRequestQuotation(req.params.id, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to save estimation quotation', error);
  }
});

router.post('/:id/quotation-pdf', express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: '15mb' }), async (req, res) => {
  try {
    let remarks;
    try {
      remarks = decodeURIComponent(req.get('X-Quotation-Remarks') || '');
    } catch {
      return res.status(400).json({ error: 'Quotation remarks could not be read. Please re-enter them and try again.' });
    }
    res.json(await uploadRequestQuotationPdf(req.params.id, req.body, {
      filename: req.get('X-File-Name'),
      quote_value: req.get('X-Quote-Value'),
      quotation_number: req.get('X-Quotation-Number'),
      remarks,
    }, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to upload estimation quotation PDF', error);
  }
});

router.get('/:id/quotation-pdf', async (req, res) => {
  try {
    const uploaded = await getUploadedRequestQuotationPdf(req.params.id, currentUser(req));
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';
    const asciiFilename = uploaded.filename.replace(/[^\x20-\x7E]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(uploaded.filename)}`);
    res.setHeader('Content-Length', uploaded.file_size);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.send(uploaded.pdf_data);
  } catch (error) {
    handleError(res, 'Unable to retrieve estimation quotation PDF', error);
  }
});

router.post('/:id/send-uploaded-quotation', salesQuotationWriteAccess, async (req, res) => {
  try {
    res.json(await sendUploadedRequestQuotation(req.params.id, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to mark uploaded quotation email as sent', error);
  }
});

router.post('/:id/submit-review', async (req, res) => {
  try {
    res.json(await submitForReview(req.params.id, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to submit estimation quotation to sales', error);
  }
});

router.post('/:id/request-revision', async (req, res) => {
  try {
    res.json(await requestRevision(req.params.id, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to request estimation revision', error);
  }
});

router.post('/:id/approve', async (req, res) => {
  try {
    res.json(await approveRequest(req.params.id, req.body, currentUser(req)));
  } catch (error) {
    handleError(res, 'Unable to approve estimation request', error);
  }
});

module.exports = router;
