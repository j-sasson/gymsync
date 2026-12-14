// POST /api/login: finishes the Spotify login and hands out a GymSync login (see lib/server.js).
import { handleLogin } from '../../lib/server.js';

export const onRequestPost = ({ request, env }) => handleLogin(request, env);
