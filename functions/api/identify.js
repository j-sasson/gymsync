// POST /api/identify: the phone sends a short WAV clip, we ask ACRCloud (or AudD) what it is.
import { handleIdentify } from '../../lib/server.js';

export const onRequestPost = ({ request, env }) => handleIdentify(request, env);
