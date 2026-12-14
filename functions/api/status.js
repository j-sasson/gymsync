// POST /api/status: setup check used by the "Check server" button.
import { handleStatus } from '../../lib/server.js';

export const onRequestPost = ({ request, env }) => handleStatus(request, env);
