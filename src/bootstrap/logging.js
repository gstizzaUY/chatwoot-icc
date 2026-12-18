// Primer import de app.js: los console.* de todos los módulos pasan por el
// logger estructurado (src/utils/logger.js) desde el arranque.
import { installConsole } from '../utils/logger.js';

installConsole();
