// GET /api/config: public settings the page needs (the Spotify Client ID is not a secret).
import { handleConfig } from '../../lib/server.js';

export const onRequestGet = ({ request, env }) => handleConfig(env, request);
