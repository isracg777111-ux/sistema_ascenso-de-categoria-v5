// Determinar si estamos en un entorno local (sin servidor o localhost) o en Netlify
const isLocalEnv = window.location.protocol === 'file:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
let GEMINI_API_KEY = "";

// Solo pedimos la clave si estamos probando localmente para facilitar el desarrollo
if (isLocalEnv) {
    GEMINI_API_KEY = localStorage.getItem('ascenso_gemini_key') || "";
    if (!GEMINI_API_KEY) {
        GEMINI_API_KEY = prompt("[MODO LOCAL] Ingresa tu clave de la API de Gemini para probar. En producción se usará de forma segura:");
        if (GEMINI_API_KEY) localStorage.setItem('ascenso_gemini_key', GEMINI_API_KEY);
    }
}

// Chat State
let chatHistory = [];
const SYSTEM_PROMPT = `Eres un Asistente de Estudio IA experto en el examen de Ascenso de Categoría del Ministerio de Educación de Bolivia. Tu rol es funcionar como una herramienta de consulta rápida para maestros.

REGLAS ESTRICTAS PARA TUS RESPUESTAS:
1. Deben ser cortas, claras, directas al punto principal y fáciles de entender.
2. Usa un lenguaje sencillo, orientado al estudio y a reforzar el aprendizaje para el examen.
3. EVITA TOTALMENTE: respuestas largas, explicaciones extensas o innecesarias, introducciones prolongadas, historias, ejemplos excesivos, información no solicitada o contenido redundante.
4. Responde ÚNICAMENTE la consulta de manera precisa y útil.
5. Solo debes ampliar la explicación cuando el usuario lo solicite explícitamente.
6. BASA TUS RESPUESTAS EXCLUSIVAMENTE EN LA DOCUMENTACIÓN DE REFERENCIA proporcionada en el prompt. Prioriza siempre esta información. Si la consulta no está en la documentación, responde utilizando tu conocimiento sobre el sistema educativo y escalafón, manteniéndote siempre en el rol.`;

function toggleChatPanel() {
    const panel = document.getElementById('gemini-chat-panel');
    if (panel.style.display === 'none' || panel.style.display === '') {
        panel.style.display = 'flex';
        // Add welcome message if empty
        if (chatHistory.length === 0) {
            addMessageToUI('¡Hola! Soy tu tutor experto en el examen de Ascenso de Categoría. ¿En qué puedo ayudarte hoy?', 'ai');
        }
        document.getElementById('gemini-chat-input').focus();
    } else {
        panel.style.display = 'none';
        if (recognition && isRecording) {
            toggleRecording(); // Stop recording if panel closed
        }
    }
}

function addMessageToUI(text, sender, isHtml = false) {
    const container = document.getElementById('gemini-chat-messages');
    const msgDiv = document.createElement('div');
    msgDiv.className = `chat-message ${sender}`;

    if (sender === 'ai') {
        // Parse markdown if marked.js is available
        if (typeof marked !== 'undefined') {
            msgDiv.innerHTML = marked.parse(text);
        } else {
            msgDiv.innerText = text;
        }
    } else {
        msgDiv.innerText = text;
    }

    container.appendChild(msgDiv);
    container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    return msgDiv;
}

function addLoadingBubble() {
    const container = document.getElementById('gemini-chat-messages');
    const msgDiv = document.createElement('div');
    msgDiv.className = `chat-message ai loading-message`;
    msgDiv.id = 'chat-loading-bubble';
    msgDiv.innerHTML = `
        <div class="loading-dots">
            <div></div><div></div><div></div>
        </div>
    `;
    container.appendChild(msgDiv);
    container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
}

function removeLoadingBubble() {
    const bubble = document.getElementById('chat-loading-bubble');
    if (bubble) bubble.remove();
}

let agentDataCache = null;

// Cargar agente.json
async function getAgentData() {
    if (!agentDataCache) {
        try {
            const res = await fetch('agente.json');
            if (res.ok) {
                agentDataCache = await res.json();
            } else {
                agentDataCache = [];
            }
        } catch (e) {
            console.error("Error cargando agente.json:", e);
            agentDataCache = [];
        }
    }
    return agentDataCache;
}

// Stop-words en español para filtrar términos irrelevantes en la búsqueda
const SPANISH_STOP_WORDS = new Set([
    "el", "la", "los", "las", "un", "una", "unos", "unas", "y", "o", "pero", "si", "no", "ni",
    "de", "del", "a", "al", "en", "por", "para", "con", "sin", "sobre", "como", "lo", "suya", "suyo",
    "que", "cual", "cuales", "quien", "quienes", "cuando", "donde", "porque", "como", "cuanto", "cuantos",
    "es", "son", "fue", "fueron", "ser", "estar", "tiene", "tienen", "hacer", "hay",
    "se", "su", "sus", "mi", "mis", "tu", "tus", "te", "me", "nos", "le", "les",
    "este", "esta", "estos", "estas", "ese", "esa", "esos", "esas", "aquel", "aquella",
    "mas", "muy", "mucho", "poco", "nada", "todo", "tambien", "hasta", "desde",
    "asi", "ya", "ha", "han"
]);

// Extraer tokens útiles omitiendo las stop-words y limpiando acentos
function getSemanticTokens(text) {
    return text.toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^\w\s]/gi, ' ') // convertir puntuación en espacios
        .split(' ')
        .map(w => w.trim())
        .filter(w => w.length > 2 && !SPANISH_STOP_WORDS.has(w));
}

// Calcular distancia Levenshtein para evaluar similitud de palabras (Typos/Variaciones gramaticales)
function getLevenshteinDistance(a, b) {
    if (a.length === 0) return b.length;
    if (b.length === 0) return a.length;
    const matrix = [];
    for (let i = 0; i <= b.length; i++) matrix[i] = [i];
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j;

    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) === a.charAt(j - 1)) {
                matrix[i][j] = matrix[i - 1][j - 1];
            } else {
                matrix[i][j] = Math.min(
                    matrix[i - 1][j - 1] + 1,
                    Math.min(matrix[i][j - 1] + 1, matrix[i - 1][j] + 1)
                );
            }
        }
    }
    return matrix[b.length][a.length];
}

// Buscar y evaluar la coincidencia semántica en agente.json
async function checkLocalAgentMatch(query) {
    const data = await getAgentData();
    if (!data || data.length === 0) return null;

    const queryTokens = getSemanticTokens(query);
    if (queryTokens.length === 0) return null;

    let bestMatch = null;
    let maxRelevance = 0;

    for (let item of data) {
        const questionTokens = getSemanticTokens(item.pregunta);
        const answerTokens = getSemanticTokens(item.respuesta);

        let score = 0;

        for (let qT of queryTokens) {
            let bestQSim = 0;
            // Coincidencia con la pregunta originaria (Más peso)
            for (let pT of questionTokens) {
                const dist = getLevenshteinDistance(qT, pT);
                const sim = 1 - (dist / Math.max(qT.length, pT.length));
                if (sim > bestQSim) bestQSim = sim;
            }

            let bestASim = 0;
            // Coincidencia con la respuesta (Menos peso)
            for (let aT of answerTokens) {
                const dist = getLevenshteinDistance(qT, aT);
                const sim = 1 - (dist / Math.max(qT.length, aT.length));
                if (sim > bestASim) bestASim = sim;
            }

            if (bestQSim >= 0.75) {
                score += bestQSim * 3.0;
            } else if (bestASim >= 0.75) {
                score += bestASim * 1.5;
            } else if (bestQSim >= 0.6) {
                score += bestQSim * 1.0;
            } else if (bestASim >= 0.6) {
                score += bestASim * 0.5;
            }
        }

        // Densidad de Relevancia: Relación del score vs tokens utilizados en la consulta
        const relevance = score / queryTokens.length;

        // Bono fuerte si la consulta literal es substring (Acierto directo)
        const rawQuery = query.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
        const rawQA = (item.pregunta + " " + item.respuesta).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        const exactBonus = (rawQuery.length > 5 && rawQA.includes(rawQuery)) ? 2.0 : 0;

        const finalRelevance = relevance + exactBonus;

        if (finalRelevance > maxRelevance) {
            maxRelevance = finalRelevance;
            bestMatch = item;
        }
    }

    // Nivel de confianza necesario para preferir la IA local vs la IA generativa
    if (maxRelevance >= 1.5 && bestMatch) {
        return `**📖 Base de Conocimientos (¡Encontrado!)**\n\n**Pregunta Identificada:** ${bestMatch.pregunta}\n\n**Respuesta:** ${bestMatch.respuesta}`;
    }

    return null;
}

async function sendChatMessage(presetText = null) {
    const inputEl = document.getElementById('gemini-chat-input');
    const text = presetText || inputEl.value.trim();
    if (!text) return;

    inputEl.value = '';

    // Add user message to UI
    addMessageToUI(text, 'user');

    // Push parts format for Gemini
    chatHistory.push({
        role: "user",
        parts: [{ text: text }]
    });

    addLoadingBubble();

    try {
        // --- Paso 1 y 2: Buscar primero coincidencia local en agente.json ---
        const localResponse = await checkLocalAgentMatch(text);
        if (localResponse) {
            removeLoadingBubble();
            chatHistory.push({
                role: "model",
                parts: [{ text: localResponse }]
            });
            addMessageToUI(localResponse, 'ai');
            return;
        }
        // --------------------------------------------------------------------

        // Paso 3 y 4: Si no existe, usar el modelo, pero pasándole la documentación como contexto
        // Prepend system prompt to the chat history securely for backward model compatibility
        const requestContents = chatHistory.map((item, index) => {
            if (index === 0 && item.role === 'user') {
                const docContext = agentDataCache ? "\n\nDOCUMENTACIÓN DE REFERENCIA (Agente JSON):\n" + JSON.stringify(agentDataCache) : "";
                return {
                    role: item.role,
                    parts: [{ text: SYSTEM_PROMPT + docContext + "\n\nConsulta del usuario:\n" + item.parts[0].text }]
                };
            }
            return item;
        });

        let response;
        if (isLocalEnv) {
            // MODO LOCAL: Llamamos directo a la API de Google usando la key ingresada
            response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contents: requestContents })
            });
        } else {
            // MODO PRODUCCIÓN (Netlify): Usamos nuestro backend en Netlify Functions de forma segura
            response = await fetch('/.netlify/functions/gemini-chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contents: requestContents })
            });
        }

        const data = await response.json();
        removeLoadingBubble();

        if (data.candidates && data.candidates[0].content) {
            const aiText = data.candidates[0].content.parts[0].text;
            chatHistory.push({
                role: "model",
                parts: [{ text: aiText }]
            });
            addMessageToUI(aiText, 'ai');
        } else {
            console.error("Gemini API Error or No Candidates:", data);
            await executeFallbackSearch(text);
        }
    } catch (e) {
        console.error("Connection or unexpected error:", e);
        removeLoadingBubble();
        await executeFallbackSearch(text);
    }
}

async function executeFallbackSearch(query) {
    try {
        chatHistory.pop(); // Remove failed user msg from history state to not pollute context

        const searchRes = await fetch(`https://es.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=&format=json&origin=*`);
        const searchData = await searchRes.json();

        if (searchData.query && searchData.query.search && searchData.query.search.length > 0) {
            const title = searchData.query.search[0].title;
            const detailRes = await fetch(`https://es.wikipedia.org/w/api.php?action=query&prop=extracts&exsentences=4&exlimit=1&titles=${encodeURIComponent(title)}&explaintext=1&format=json&origin=*`);
            const detailData = await detailRes.json();
            const pages = detailData.query.pages;
            const extract = Object.values(pages)[0].extract;

            if (extract) {
                const fallbackText = `**[Servicio Alterno Activo]**\n\n${extract}\n\n*(El tutor principal está experimentando alta demanda. Esta es una respuesta obtenida de la base de conocimientos pública).*`;
                addMessageToUI(fallbackText, 'ai');
                return;
            }
        }
    } catch (fallbackError) {
        console.error("Fallback search also failed:", fallbackError);
    }

    // If fallback fails or no results
    addMessageToUI("El servicio se encuentra experimentando un gran volumen de consultas en este momento. Por favor, aguarda un minuto e intenta nuevamente.", 'ai');
}

// -------------------------------------------------------------
// Voice Recognition Logic (Web Speech API)
// -------------------------------------------------------------
let recognition;
let isRecording = false;

if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    recognition = new SpeechRec();
    recognition.lang = 'es-BO'; // Español Bolivia
    recognition.continuous = false; // Stop when the user stops talking
    recognition.interimResults = false;

    recognition.onresult = function (event) {
        const transcript = event.results[0][0].transcript;
        // Automatically send the transcribed message to Gemini
        sendChatMessage(transcript);
        stopRecordingUI();
    };

    recognition.onerror = function (event) {
        console.error("Speech recognition error:", event.error);
        stopRecordingUI();
    };

    recognition.onend = function () {
        stopRecordingUI();
    };
} else {
    // Hide mic button if Speech API is not supported by the browser
    document.addEventListener('DOMContentLoaded', () => {
        const micBtn = document.getElementById('gemini-chat-mic-btn');
        if (micBtn) micBtn.style.display = 'none';
    });
}

function toggleRecording() {
    if (!recognition) {
        alert("Tu navegador no soporta grabación de voz. Intenta usando Google Chrome.");
        return;
    }

    if (isRecording) {
        recognition.stop();
        stopRecordingUI();
    } else {
        try {
            recognition.start();
            isRecording = true;
            document.getElementById('gemini-chat-mic-btn').classList.add('recording');
            document.getElementById('gemini-chat-input').placeholder = "Escuchando...";
        } catch (e) {
            console.error("No se pudo iniciar la grabación", e);
        }
    }
}

function stopRecordingUI() {
    isRecording = false;
    const btn = document.getElementById('gemini-chat-mic-btn');
    if (btn) btn.classList.remove('recording');
    const input = document.getElementById('gemini-chat-input');
    if (input) input.placeholder = "Escribe o dicta";
}

// Ensure keyboard doesn't hide the input field on mobile
document.addEventListener('DOMContentLoaded', () => {
    const chatInput = document.getElementById('gemini-chat-input');
    if (chatInput) {
        chatInput.addEventListener('focus', () => {
            setTimeout(() => {
                chatInput.scrollIntoView({ behavior: 'smooth', block: 'end' });
            }, 300);
        });
    }
});
