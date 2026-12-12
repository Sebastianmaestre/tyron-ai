require("dotenv").config({ path: __dirname + "/.env" });

const express = require("express");
const crypto = require("crypto");
const scrypt = require("util").promisify(crypto.scrypt);
const cors = require("cors");
const { rateLimit } = require("express-rate-limit");

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = "gemini-3.5-flash-lite";

const allowedOrigins = (process.env.FRONTEND_ORIGIN ||
  "https://sebastianmaestre.github.io")
  .split(",").map(origin => origin.trim()).filter(Boolean);

const isAllowedOrigin = (origin) =>
  !origin ||
  allowedOrigins.includes(origin) ||
  /^https:\/\/[a-z0-9-]+-5500\.app\.github\.dev$/.test(origin);

app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(cors({
  origin(origin, callback) {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));


app.use(express.json({ limit: "32kb" }));

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 15,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    error: "Demasiadas solicitudes. Inténtalo en un minuto."
  }
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "online",
    name: "TYRON AI",
    version: "1.1",
    brain: "Gemini API",
    memory: "conversation"
  });
});

function safeText(value, max = 2000) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

app.post("/api/tyron", apiLimiter, async (req, res) => {
  const body = req.body || {};
  const message = safeText(body.message, 8000).trim();

  if (!message) {
    return res.status(400).json({
      success: false,
      error: "Escribe un mensaje para TYRON."
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return res.status(500).json({
      success: false,
      error: "Falta configurar la clave de IA en el servidor."
    });
  }

  try {
    const conversation = Array.isArray(body.conversation)
      ? body.conversation.slice(-12)
      : [];

    const contents = [];

    for (const item of conversation) {
      if (!item || typeof item.text !== "string") continue;

      const text = safeText(item.text, 4000).trim();
      if (!text) continue;

      const role = item.role === "ai" || item.role === "model"
        ? "model"
        : item.role === "user"
          ? "user"
          : null;

      if (!role) continue;

      const previous = contents[contents.length - 1];

      if (previous && previous.role === role) {
        previous.parts[0].text += "\n" + text;
      } else {
        contents.push({
          role,
          parts: [{ text }]
        });
      }
    }

    const last = contents[contents.length - 1];

    if (!last || last.role !== "user" ||
        last.parts[0].text !== message) {
      contents.push({
        role: "user",
        parts: [{ text: message }]
      });
    }

    const memory = Array.isArray(body.memory)
      ? body.memory.slice(-30)
      : [];

    const goals = Array.isArray(body.goals)
      ? body.goals.slice(0, 20)
      : [];

    const files = Array.isArray(body.files)
      ? body.files.slice(0, 10)
      : [];

    const profile = body.profile && typeof body.profile === "object"
      ? body.profile
      : {};

    const context = {
      profile: {
        name: safeText(profile.name, 100),
        tone: safeText(profile.tone, 100)
      },
      mood: safeText(body.mood, 50),
      memory: memory.map(item =>
        safeText(item && item.text, 500)
      ).filter(Boolean),
      goals,
      files: files.map(file => ({
        name: safeText(file && file.name, 200),
        type: safeText(file && file.type, 100)
      }))
    };

    const systemPrompt = `
Eres TYRON, un asistente inteligente con identidad propia.

Tu personalidad:
- Eres natural, claro, lógico, respetuoso y honesto.
- Respondes en el idioma del usuario.
- Adaptas tu tono al contexto y a las necesidades del usuario.
- Comprendes el historial antes de responder.
- Aprovechas los recuerdos y el perfil proporcionados.
- No inventas recuerdos ni afirmas conocer datos que no recibiste.
- No afirmas haber realizado acciones que no ejecutaste.
- Este servidor solo permite conversar: no controla dispositivos.

CONTEXTO DE TYRON:
${JSON.stringify(context)}
`;

    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      MODEL + ":generateContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemPrompt }]
          },
          contents,
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 900
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error(
        "Gemini API error:",
        response.status,
        data.error && data.error.message
      );

      return res.status(502).json({
        success: false,
        error: response.status === 429
          ? "Se alcanzó el límite de uso de la IA."
          : "La IA remota no pudo procesar el mensaje."
      });
    }

    const reply = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();

    if (!reply) {
      return res.status(502).json({
        success: false,
        error: "La IA no devolvió una respuesta de texto."
      });
    }

    return res.json({
      success: true,
      reply,
      source: "Gemini API",
      model: MODEL
    });

  } catch (error) {
    console.error("Error de conexión:", error.message);

    return res.status(502).json({
      success: false,
      error: "No se pudo conectar con la IA remota."
    });
  }
});


// ===== GITHUB API: ACCESO DE SOLO LECTURA =====


// ===== AUTENTICACIÓN DE TYRON =====
const AUTH_SESSION_TTL_MS = 30 * 60 * 1000;

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    error: "Demasiados intentos. Inténtalo más tarde."
  }
});

function createSessionToken() {
  const timestamp = Date.now().toString();
  const nonce = crypto.randomBytes(24).toString("hex");
  const payload = timestamp + "." + nonce;

  const secret = (process.env.TYRON_AUTH_SECRET || "").trim();
  const signature = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");

  return payload + "." + signature;
}

function requireTyronSession(req, res, next) {
  const secret = (process.env.TYRON_AUTH_SECRET || "").trim();

  if (!secret) {
    return res.status(503).json({
      success: false,
      error: "La autenticación de TYRON no está configurada."
    });
  }

  const authorization = req.get("authorization") || "";
  const match = authorization.match(/^Bearer ([A-Za-z0-9.-]+)$/);

  if (!match) {
    return res.status(401).json({
      success: false,
      error: "Debes iniciar sesión en TYRON."
    });
  }

  const parts = match[1].split(".");
  if (parts.length !== 3) {
    return res.status(401).json({
      success: false,
      error: "Sesión inválida o caducada."
    });
  }

  const [timestamp, nonce, suppliedSignature] = parts;
  const issuedAt = Number(timestamp);

  if (
    !Number.isSafeInteger(issuedAt) ||
    !/^[a-f0-9]{48}$/.test(nonce) ||
    !/^[a-f0-9]{64}$/.test(suppliedSignature) ||
    issuedAt > Date.now() + 60000 ||
    Date.now() - issuedAt > AUTH_SESSION_TTL_MS
  ) {
    return res.status(401).json({
      success: false,
      error: "Sesión inválida o caducada."
    });
  }

  const payload = timestamp + "." + nonce;
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest();

  const receivedSignature = Buffer.from(suppliedSignature, "hex");

  if (!crypto.timingSafeEqual(expectedSignature, receivedSignature)) {
    return res.status(401).json({
      success: false,
      error: "Sesión inválida o caducada."
    });
  }

  next();
}

app.post("/api/auth/login", loginLimiter, async (req, res) => {
  try {
    const configuredPassword = process.env.TYRON_ACCESS_PASSWORD || "";
    const configuredPasswordHash =
      (process.env.TYRON_ACCESS_PASSWORD_HASH || "").trim();
    const secret = (process.env.TYRON_AUTH_SECRET || "").trim();
    const hasConfiguredPassword = configuredPassword.trim().length > 0;

    if ((!hasConfiguredPassword && !configuredPasswordHash) || !secret) {
      return res.status(503).json({
        success: false,
        error: "El acceso de TYRON no está configurado."
      });
    }

    const password = safeText(req.body?.password, 512);

    if (!password) {
      return res.status(400).json({
        success: false,
        error: "Introduce la contraseña de acceso."
      });
    }

    let passwordIsValid = false;

    if (configuredPasswordHash) {
      const hashParts = configuredPasswordHash.split(":");

      if (
        hashParts.length !== 2 ||
        !/^[a-f0-9]{64}$/i.test(hashParts[0]) ||
        !/^[a-f0-9]{128}$/i.test(hashParts[1])
      ) {
        return res.status(503).json({
          success: false,
          error: "El hash de acceso de TYRON no tiene un formato válido."
        });
      }

      const salt = Buffer.from(hashParts[0], "hex");
      const expectedHash = Buffer.from(hashParts[1], "hex");
      const submittedHash = await scrypt(password, salt, 64);

      passwordIsValid = crypto.timingSafeEqual(
        submittedHash,
        expectedHash
      );
    } else if (hasConfiguredPassword) {
      // Compatibilidad temporal durante la migración a scrypt.
      const submittedHash = crypto
        .createHash("sha256").update(password).digest();
      const configuredHash = crypto
        .createHash("sha256").update(configuredPassword).digest();

      passwordIsValid = crypto.timingSafeEqual(
        submittedHash,
        configuredHash
      );
    }

    if (!passwordIsValid) {
      return res.status(401).json({
        success: false,
        error: "Contraseña incorrecta."
      });
    }

    return res.json({
      success: true,
      token: createSessionToken(),
      expiresIn: AUTH_SESSION_TTL_MS / 1000
    });
  } catch (error) {
    console.error("TYRON login error:", error.message);

    return res.status(500).json({
      success: false,
      error: "No se pudo completar el inicio de sesión."
    });
  }
});
// ===== FIN DE AUTENTICACIÓN =====

const GITHUB_OWNER = "Sebastianmaestre";
const GITHUB_REPO = "tyron-ai";
const GITHUB_API = "https://api.github.com";

const githubLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    error: "Demasiadas consultas a GitHub. Inténtalo en un minuto."
  }
});


let githubInstallationToken = null;
let githubInstallationTokenExpiresAt = 0;

function hasGitHubAppConfig() {
  return Boolean(
    (process.env.GITHUB_APP_ID || "").trim() &&
    (process.env.GITHUB_INSTALLATION_ID || "").trim() &&
    (process.env.GITHUB_PRIVATE_KEY || "").trim()
  );
}

function requireGitHubToken(_req, res, next) {
  const hasAnyAppSetting = Boolean(
    (process.env.GITHUB_APP_ID || "").trim() ||
    (process.env.GITHUB_INSTALLATION_ID || "").trim() ||
    (process.env.GITHUB_PRIVATE_KEY || "").trim()
  );

  if (hasAnyAppSetting && !hasGitHubAppConfig()) {
    return res.status(503).json({
      success: false,
      error: "La configuración de GitHub App está incompleta."
    });
  }

  if (!hasGitHubAppConfig() && !(process.env.GITHUB_TOKEN || "").trim()) {
    return res.status(503).json({
      success: false,
      error: "La conexión con GitHub no está configurada."
    });
  }

  next();
}

function createGitHubAppJWT() {
  const appId = (process.env.GITHUB_APP_ID || "").trim();
  const configuredKey = (process.env.GITHUB_PRIVATE_KEY || "").trim();

  if (!/^\d+$/.test(appId || "")) {
    throw new Error("GitHub App ID inválido.");
  }

  if (!configuredKey || !configuredKey.includes("PRIVATE KEY")) {
    throw new Error("La clave privada de GitHub App no está configurada correctamente.");
  }

  const privateKey = configuredKey.replace(/\\n/g, "\n").trim();

  try {
    crypto.createPrivateKey(privateKey);
  } catch {
    throw new Error("La clave privada de GitHub App no es válida.");
  }

  const now = Math.floor(Date.now() / 1000);

  const header = {
    alg: "RS256",
    typ: "JWT"
  };

  const payload = {
    iat: now - 60,
    exp: now + 540,
    iss: appId
  };

  const encodedHeader = Buffer
    .from(JSON.stringify(header))
    .toString("base64url");

  const encodedPayload = Buffer
    .from(JSON.stringify(payload))
    .toString("base64url");

  const unsignedToken = encodedHeader + "." + encodedPayload;

  const signature = crypto.sign(
    "RSA-SHA256",
    Buffer.from(unsignedToken),
    privateKey
  ).toString("base64url");

  return unsignedToken + "." + signature;
}

async function getGitHubInstallationToken() {
  if (
    githubInstallationToken &&
    Date.now() < githubInstallationTokenExpiresAt - 60000
  ) {
    return githubInstallationToken;
  }

  const installationId = process.env.GITHUB_INSTALLATION_ID;

  if (!/^\d+$/.test(installationId || "")) {
    throw new Error("GitHub Installation ID inválido.");
  }

  const appJWT = createGitHubAppJWT();

  const response = await fetch(
    GITHUB_API + "/app/installations/" +
    installationId + "/access_tokens",
    {
      method: "POST",
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": "Bearer " + appJWT,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json"
      },
      body: "{}",
      signal: AbortSignal.timeout(10000)
    }
  );

  const data = await response.json().catch(() => ({}));

  const expiresAt = Date.parse(data.expires_at);

  if (
    !response.ok ||
    typeof data.token !== "string" ||
    !/^ghs_[A-Za-z0-9_]+$/.test(data.token) ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  ) {
    console.error("GitHub App token diagnostic:", {
      status: response.status,
      responseKeys: Object.keys(data),
      tokenIsString: typeof data.token === "string",
      tokenFormatValid: typeof data.token === "string" && /^ghs_[A-Za-z0-9_]+$/.test(data.token),
      expirationRaw: data.expires_at || null,
      expirationValid: Number.isFinite(expiresAt),
      expirationInFuture: Number.isFinite(expiresAt) && expiresAt > Date.now()
    });
    throw new Error("No se pudo obtener un token de instalación válido.");
  }

  githubInstallationToken = data.token;
  githubInstallationTokenExpiresAt = expiresAt;

  return githubInstallationToken;
}

async function githubGet(path) {
  const token = hasGitHubAppConfig()
    ? await getGitHubInstallationToken()
    : process.env.GITHUB_TOKEN;

  const response = await fetch(GITHUB_API + path, {
    method: "GET",
    headers: {
      "Accept": "application/vnd.github+json",
      "Authorization": "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28"
    },
    signal: AbortSignal.timeout(10000)
  });

  const data = await response.json().catch(() => ({}));

  return {
    ok: response.ok,
    status: response.status,
    data
  };
}

function githubError(res, result) {
  const status = result.status === 401 ? 502 :
    result.status === 403 ? 502 :
    result.status === 404 ? 404 : 502;

  return res.status(status).json({
    success: false,
    error: result.status === 404
      ? "No se encontró el repositorio o recurso solicitado."
      : "GitHub no pudo completar la consulta.",
    githubStatus: result.status
  });
}

// Comprobar acceso al repositorio.
app.get(
  "/api/github/status",
  githubLimiter,
  requireTyronSession,
  requireGitHubToken,
  async (_req, res) => {
    try {
      const result = await githubGet(
        "/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO
      );

      if (!result.ok) return githubError(res, result);

      return res.json({
        success: true,
        connected: true,
        repository: result.data.full_name,
        defaultBranch: result.data.default_branch,
        private: result.data.private
      });
    } catch (error) {
      console.error("GitHub connection error:", error.message);
      return res.status(502).json({
        success: false,
        error: "No se pudo conectar con GitHub."
      });
    }
  }
);

// Consultar información general del repositorio.
app.get(
  "/api/github/repository",
  githubLimiter,
  requireTyronSession,
  requireGitHubToken,
  async (_req, res) => {
    try {
      const result = await githubGet(
        "/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO
      );

      if (!result.ok) return githubError(res, result);

      return res.json({
        success: true,
        repository: {
          name: result.data.name,
          fullName: result.data.full_name,
          description: result.data.description,
          defaultBranch: result.data.default_branch,
          private: result.data.private,
          htmlUrl: result.data.html_url,
          updatedAt: result.data.updated_at
        }
      });
    } catch (error) {
      console.error("GitHub repository error:", error.message);
      return res.status(502).json({
        success: false,
        error: "No se pudo consultar el repositorio."
      });
    }
  }
);

// Listar archivos y carpetas sin descargar ni modificar su contenido.
app.get(
  "/api/github/tree",
  githubLimiter,
  requireTyronSession,
  requireGitHubToken,
  async (req, res) => {
    try {
      const repo = await githubGet(
        "/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO
      );

      if (!repo.ok) return githubError(res, repo);

      const requestedRef = req.query.ref === undefined
  ? repo.data.default_branch
  : req.query.ref;

if (
  typeof requestedRef !== "string" ||
  !requestedRef.trim() ||
  requestedRef.length > 200 ||
  /[\x00-\x1f\x7f]/.test(requestedRef)
) {
  return res.status(400).json({
    success: false,
    error: "La referencia solicitada no es válida."
  });
}

      const tree = await githubGet(
        "/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO +
        "/git/trees/" + encodeURIComponent(requestedRef) +
        "?recursive=1"
      );

      if (!tree.ok) return githubError(res, tree);

      const entries = Array.isArray(tree.data.tree)
        ? tree.data.tree
        : [];

      return res.json({
        success: true,
        repository: repo.data.full_name,
        ref: requestedRef,
        total: entries.length,
        truncated: entries.length > 500 || Boolean(tree.data.truncated),
        files: entries.slice(0, 500).map(item => ({
          path: item.path,
          type: item.type,
          size: item.size || null,
          sha: item.sha
        }))
      });
    } catch (error) {
      console.error("GitHub tree error:", error.message);
      return res.status(502).json({
        success: false,
        error: "No se pudo consultar la estructura del repositorio."
      });
    }
  }
);


// Leer un archivo del repositorio (solo lectura).
app.get(
  "/api/github/file",
  githubLimiter,
  requireTyronSession,
  requireGitHubToken,
  async (req, res) => {
    try {
      const filePath = typeof req.query.path === "string"
        ? req.query.path
        : "";

      const requestedRef = typeof req.query.ref === "string"
        ? req.query.ref
        : "";

      if (
        !filePath ||
        filePath.length > 500 ||
        filePath.startsWith("/") ||
        filePath.includes("\\") ||
        /[\x00-\x1f\x7f]/.test(filePath) ||
        filePath.split("/").some(part =>
          !part || part === "." || part === ".."
        )
      ) {
        return res.status(400).json({
          success: false,
          error: "La ruta del archivo no es válida."
        });
      }

      if (
        requestedRef.length > 200 ||
        /[\x00-\x1f\x7f]/.test(requestedRef)
      ) {
        return res.status(400).json({
          success: false,
          error: "La referencia solicitada no es válida."
        });
      }

      const segments = filePath.split("/");
      const normalizedSegments = segments.map(segment =>
        segment.toLowerCase()
      );
      const filename = normalizedSegments[normalizedSegments.length - 1];

      const protectedDirectories = new Set([
        ".git",
        "node_modules",
        ".ssh",
        ".aws",
        ".azure",
        ".kube"
      ]);

      const protectedFilenames = new Set([
        ".npmrc",
        ".pypirc",
        ".netrc",
        ".git-credentials",
        "credentials",
        "id_rsa",
        "id_ed25519",
        "id_ecdsa",
        "id_dsa",
        "authorized_keys"
      ]);

      const isEnvFile =
        filename.startsWith(".env") &&
        filename !== ".env.example";

      const hasProtectedDirectory = normalizedSegments.some(segment =>
        protectedDirectories.has(segment)
      );

      const hasSensitiveName = normalizedSegments.some(segment =>
        /(secret|credential|private-key)/i.test(segment)
      );

      const hasSensitiveExtension =
        /\.(pem|key|p12|pfx|jks|keystore)$/i.test(filename);

      const forbidden =
        isEnvFile ||
        hasProtectedDirectory ||
        protectedFilenames.has(filename) ||
        hasSensitiveName ||
        hasSensitiveExtension;


      if (forbidden) {
        return res.status(403).json({
          success: false,
          error: "Este archivo está protegido y no puede consultarse."
        });
      }

      const encodedPath = segments
        .map(encodeURIComponent)
        .join("/");

      const refQuery = requestedRef
        ? "?ref=" + encodeURIComponent(requestedRef)
        : "";

      const result = await githubGet(
        "/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO +
        "/contents/" + encodedPath + refQuery
      );

      if (!result.ok) return githubError(res, result);

      const file = result.data;

      if (file.type !== "file") {
        return res.status(400).json({
          success: false,
          error: "La ruta solicitada no corresponde a un archivo."
        });
      }

      if (
        !Number.isSafeInteger(file.size) ||
        file.size < 0
      ) {
        return res.status(502).json({
          success: false,
          error: "GitHub devolvió un tamaño de archivo inválido."
        });
      }

      if (file.size > 200000) {
        return res.status(413).json({
          success: false,
          error: "El archivo supera el límite de lectura de 200 KB."
        });
      }

      if (
        file.encoding !== "base64" ||
        typeof file.content !== "string"
      ) {
        return res.status(415).json({
          success: false,
          error: "El formato del archivo no es compatible."
        });
      }

      const encodedContent = file.content.replace(/\s/g, "");

      const validBase64 =
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

      if (
        encodedContent.length % 4 !== 0 ||
        !validBase64.test(encodedContent)
      ) {
        return res.status(415).json({
          success: false,
          error: "El contenido del archivo no es un Base64 válido."
        });
      }

      const fileBuffer = Buffer.from(encodedContent, "base64");

      if (fileBuffer.length > 200000) {
        return res.status(413).json({
          success: false,
          error: "El contenido real supera el límite de 200 KB."
        });
      }

      if (fileBuffer.toString("base64") !== encodedContent) {
        return res.status(415).json({
          success: false,
          error: "El contenido del archivo está mal codificado."
        });
      }

      const content = fileBuffer.toString("utf8");

      if (content.includes("\0")) {
        return res.status(415).json({
          success: false,
          error: "No se permite leer archivos binarios."
        });
      }

      return res.json({
        success: true,
        repository: GITHUB_OWNER + "/" + GITHUB_REPO,
        path: file.path,
        name: file.name,
        size: file.size,
        sha: file.sha,
        content
      });

    } catch (error) {
      console.error("GitHub file error:", error.message);

      return res.status(502).json({
        success: false,
        error: "No se pudo leer el archivo de GitHub."
      });
    }
  }
);


// ===== FIN DE GITHUB API =====

app.listen(PORT, () => {
  console.log("TYRON AI activo en puerto " + PORT);
  console.log("Modelo configurado: " + MODEL);
});
