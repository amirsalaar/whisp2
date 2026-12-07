export type BreakUiMode = "demo" | "worst" | "empty" | "one" | "huge";

export interface MockAppConfig {
  provider: "open_a_i" | "groq" | "gemini" | "local_whisper" | "parakeet";
  recording_mode: "press_and_hold" | "toggle";
  hotkey:
    | "left_option"
    | "right_option"
    | "left_command"
    | "right_command"
    | "right_control"
    | "fn";
  openai_api_url: string;
  openai_model: string;
  groq_api_url: string;
  groq_model: string;
  gemini_model: string;
  play_completion_sound: boolean;
  save_history: boolean;
  show_hud: boolean;
  language: string | null;
  max_history_entries: number | null;
  local_whisper_model_path: string | null;
  parakeet_model_path: string | null;
  input_device: string | null;
  hud_position: [number, number] | null;
  auto_check_updates: boolean;
}

export interface MockUpdateInfo {
  current_version: string;
  latest_version: string;
  release_url: string;
  release_notes: string;
  published_at: string | null;
  zip_download_url: string | null;
  sha256_url: string | null;
  can_auto_update: boolean;
}

export interface MockHistoryEntry {
  id: string;
  text: string;
  source_app: string | null;
  provider: string;
  word_count: number;
  char_count: number;
  created_at: string;
}

export interface MockDictEntry {
  from: string;
  to: string;
}

export interface MockModelInfo {
  name: string;
  filename: string;
  size_mb: number;
  description: string;
}

export interface BreakUiDataset {
  config: MockAppConfig;
  appVersion: string;
  pendingUpdate: MockUpdateInfo | null;
  updateInstallError: string | null;
  history: MockHistoryEntry[];
  dictionary: MockDictEntry[];
  models: MockModelInfo[];
  downloadedModels: string[];
  parakeetModels: MockModelInfo[];
  downloadedParakeetModels: string[];
  inputDevices: string[];
  apiKeys: Record<string, string | null>;
  permissions: {
    microphone: boolean | null;
    accessibility: boolean | null;
    inputMonitoring: boolean | null;
  };
  desktopLog: string;
  iosLog: string;
}

const DEMO_MODELS: MockModelInfo[] = [
  {
    name: "tiny.en",
    filename: "ggml-tiny.en.bin",
    size_mb: 75,
    description: "Fastest, English only",
  },
  {
    name: "base.en",
    filename: "ggml-base.en.bin",
    size_mb: 142,
    description: "Recommended, English only",
  },
  {
    name: "large-v3-turbo-q5_0",
    filename: "ggml-large-v3-turbo-q5_0.bin",
    size_mb: 547,
    description: "High accuracy, quantized",
  },
  {
    name: "large-v3-turbo",
    filename: "ggml-large-v3-turbo.bin",
    size_mb: 1600,
    description: "Best accuracy",
  },
];

const DEMO_PARAKEET: MockModelInfo[] = [
  {
    name: "parakeet-tdt-0.6b-v3-int8",
    filename: "parakeet-tdt-0.6b-v3-int8",
    size_mb: 640,
    description: "Fast on-device int8 ONNX · 25 European languages",
  },
];

const LONG_DICTATED_ESSAY = [
  "Following up on the Q3 infrastructure review with Aleksandra Wiśniewska-Kowalczyk and Christopher Alexander Montgomery III: we verified the new speech pipeline across macOS 26 and iOS 26 devices, confirmed that local Parakeet int8 inference stays under 180 milliseconds on M3 Max, and compared word-error rates against Groq Whisper large-v3-turbo and Gemini 3.5 Transcribe.",
  "Key link for the release notes and benchmark table: https://example.com/workspaces/acme/projects/q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved — please check the latency percentiles before Friday's cut.",
  "Second action item: migrate the remaining team workspaces off the legacy endpoint at https://speech-gateway.northwind-industries-holdings.example.com/workspaces/enterprise/v1/audio/transcriptions and notify bartholomew.fitzgerald@northwind-industries-holdings.example.com once the staging verification passes.",
  "Third action item: double-check pronunciation overrides for Đặng Thị Ngọc Hân, Seán O'Brien-Ó Súilleabháin, María José de la Cruz y Fernández, and Benachrichtigungseinstellungen so technical nouns and names survive post-processing intact.",
  "Finally, attach Q3 Board Deck — FINAL (revised) v12 [approved by legal].pdf and IMG_20250914_183022_HDR_portrait_edited_edited.HEIC to ticket 9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f before the 5 PM Pacific freeze.",
].join("\n\n");

function makeHugeHistory(count: number): MockHistoryEntry[] {
  const apps = [
    "Slack",
    "Notes",
    "Visual Studio Code",
    "Microsoft Visual Studio Code — Insiders (Remote SSH)",
    null,
    "Mail",
    "Cursor",
  ];
  const baseMs = Date.UTC(2026, 11, 6, 22, 0, 0);
  const out: MockHistoryEntry[] = [];
  for (let i = 0; i < count; i++) {
    const text =
      i % 12 === 0
        ? `Dictation #${i + 1}: Reviewed Q3 architecture notes with Aleksandra Wiśniewska-Kowalczyk and linked https://example.com/workspaces/acme/projects/q3-launch/docs/${i.toString(16).padStart(8, "0")} for follow-up.`
        : `Dictation entry #${i + 1} captured during standup notes.`;
    out.push({
      id: `huge-hist-${i + 1}`,
      text,
      source_app: apps[i % apps.length],
      provider: i % 2 === 0 ? "local_whisper" : "groq",
      word_count: text.split(/\s+/).length,
      char_count: text.length,
      created_at: new Date(baseMs - i * 420_000).toISOString(),
    });
  }
  return out;
}

function makeHugeDictionary(count: number): MockDictEntry[] {
  const out: MockDictEntry[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      from: `spoken phrase ${i + 1}`,
      to:
        i % 25 === 0
          ? `replacement-identifier-${i + 1}@northwind-industries-holdings.example.com`
          : `ReplacementTerm${i + 1}`,
    });
  }
  return out;
}

export function buildDataset(mode: BreakUiMode): BreakUiDataset {
  if (mode === "empty") {
    return {
      config: {
        provider: "local_whisper",
        recording_mode: "press_and_hold",
        hotkey: "right_command",
        openai_api_url: "https://api.openai.com/v1/audio/transcriptions",
        openai_model: "whisper-1",
        groq_api_url: "https://api.groq.com/openai/v1/audio/transcriptions",
        groq_model: "whisper-large-v3-turbo",
        gemini_model: "gemini-3.5-transcribe",
        play_completion_sound: false,
        save_history: true,
        show_hud: false,
        language: null,
        max_history_entries: null,
        local_whisper_model_path: null,
        parakeet_model_path: null,
        input_device: null,
        hud_position: null,
        auto_check_updates: false,
      },
      appVersion: "",
      pendingUpdate: null,
      updateInstallError: null,
      history: [],
      dictionary: [],
      models: [],
      downloadedModels: [],
      parakeetModels: [],
      downloadedParakeetModels: [],
      inputDevices: [],
      apiKeys: {
        openai_api_key: null,
        groq_api_key: null,
        gemini_api_key: null,
      },
      permissions: {
        microphone: false,
        accessibility: false,
        inputMonitoring: false,
      },
      desktopLog: "",
      iosLog: "",
    };
  }

  if (mode === "one") {
    return {
      config: {
        provider: "local_whisper",
        recording_mode: "toggle",
        hotkey: "right_option",
        openai_api_url: "https://api.openai.com/v1/audio/transcriptions",
        openai_model: "whisper-1",
        groq_api_url: "https://api.groq.com/openai/v1/audio/transcriptions",
        groq_model: "whisper-large-v3-turbo",
        gemini_model: "gemini-3.5-transcribe",
        play_completion_sound: true,
        save_history: true,
        show_hud: true,
        language: "en",
        max_history_entries: 100,
        local_whisper_model_path: "ggml-base.en.bin",
        parakeet_model_path: "parakeet-tdt-0.6b-v3-int8",
        input_device: "MacBook Pro Microphone",
        hud_position: null,
        auto_check_updates: true,
      },
      appVersion: "1.10.1",
      pendingUpdate: null,
      updateInstallError: null,
      history: [
        {
          id: "one-1",
          text: "Hello",
          source_app: "Notes",
          provider: "local_whisper",
          word_count: 1,
          char_count: 5,
          created_at: new Date().toISOString(),
        },
      ],
      dictionary: [{ from: "whisp rs", to: "whisp-rs" }],
      models: [DEMO_MODELS[1]],
      downloadedModels: [DEMO_MODELS[1].name],
      parakeetModels: [DEMO_PARAKEET[0]],
      downloadedParakeetModels: [DEMO_PARAKEET[0].name],
      inputDevices: ["MacBook Pro Microphone"],
      apiKeys: {
        openai_api_key: null,
        groq_api_key: null,
        gemini_api_key: null,
      },
      permissions: {
        microphone: true,
        accessibility: true,
        inputMonitoring: true,
      },
      desktopLog: "2026-12-06T23:16:07Z INFO whisp: transcribed 1 word\n",
      iosLog: "2026-12-06T23:16:07Z INFO ios: transcribed 1 word\n",
    };
  }

  if (mode === "huge") {
    const devices = Array.from(
      { length: 30 },
      (_, i) =>
        i % 4 === 0
          ? `Audio Interface Channel ${i + 1} — Studio Preamp Rack (48kHz)`
          : `Input Device ${i + 1}`,
    );
    return {
      config: {
        provider: "local_whisper",
        recording_mode: "press_and_hold",
        hotkey: "right_command",
        openai_api_url: "https://api.openai.com/v1/audio/transcriptions",
        openai_model: "whisper-1",
        groq_api_url: "https://api.groq.com/openai/v1/audio/transcriptions",
        groq_model: "whisper-large-v3-turbo",
        gemini_model: "gemini-3.5-transcribe",
        play_completion_sound: true,
        save_history: true,
        show_hud: true,
        language: null,
        max_history_entries: null,
        local_whisper_model_path: "ggml-large-v3-turbo.bin",
        parakeet_model_path: "parakeet-tdt-0.6b-v3-int8",
        input_device: devices[0],
        hud_position: null,
        auto_check_updates: true,
      },
      appVersion: "1.10.1",
      pendingUpdate: null,
      updateInstallError: null,
      history: makeHugeHistory(1284),
      dictionary: makeHugeDictionary(1000),
      models: DEMO_MODELS,
      downloadedModels: ["base.en", "large-v3-turbo"],
      parakeetModels: DEMO_PARAKEET,
      downloadedParakeetModels: ["parakeet-tdt-0.6b-v3-int8"],
      inputDevices: devices,
      apiKeys: {
        openai_api_key: "••••••••",
        groq_api_key: "••••••••",
        gemini_api_key: null,
      },
      permissions: {
        microphone: true,
        accessibility: true,
        inputMonitoring: true,
      },
      desktopLog: Array.from(
        { length: 200 },
        (_, i) =>
          `2026-12-06T23:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z INFO whisp::pipeline: transcribed ${i + 12} chars via local_whisper`,
      ).join("\n"),
      iosLog: "2026-12-06T23:00:00Z INFO ios: 1,284 entries indexed\n",
    };
  }

  if (mode === "worst") {
    const longestDevice =
      "Universal Audio Apollo Twin X Quad Thunderbolt 3 (Built-in Line In / Preamp 1-2)";
    const worstDevices = [
      "MacBook Pro Microphone",
      "Aleksandra Wiśniewska-Kowalczyk's AirPods Max (Hands-Free AG Audio)",
      longestDevice,
      "USB-Audio - Focusrite Scarlett 18i20 4th Gen (24-bit/192kHz)",
      "Đặng Thị Ngọc Hân's iPhone Continuity Microphone",
      "Benachrichtigungseinstellungen-Virtual-Aggregate-Device-01",
    ];
    return {
      config: {
        provider: "local_whisper",
        recording_mode: "press_and_hold",
        hotkey: "right_command",
        openai_api_url:
          "https://speech-gateway.northwind-industries-holdings.example.com/workspaces/enterprise/v1/audio/transcriptions?deployment=whisper-prod-us-west-2",
        openai_model: "gpt-4o-transcribe",
        groq_api_url:
          "https://speech-gateway.northwind-industries-holdings.example.com/openai/v1/audio/transcriptions?region=eu-central-1",
        groq_model: "distil-whisper-large-v3-en",
        gemini_model: "gemini-3.5-transcribe",
        play_completion_sound: true,
        save_history: true,
        show_hud: true,
        language: "sr-Latn-RS",
        max_history_entries: 1000,
        local_whisper_model_path:
          "/Users/aleksandra.wisniewska-kowalczyk/Library/Application Support/com.whisp2.app/models/Q3-Board-Deck-whisper-large-v3-turbo-q5_0-FINAL-v12.bin",
        parakeet_model_path: "parakeet-tdt-0.6b-v3-int8",
        input_device: longestDevice,
        hud_position: null,
        auto_check_updates: true,
      },
      appVersion: "1.10.1-rc.12+20261206.abcdef123456",
      pendingUpdate: {
        current_version: "1.10.1-rc.12+20261206.abcdef123456",
        latest_version: "2.14.0-beta.3+build.99421",
        release_url:
          "https://example.com/workspaces/acme/projects/whisp2/releases/tag/v2.14.0-beta.3+build.99421",
        release_notes: [
          "## What's Changed in v2.14.0-beta.3+build.99421",
          "- Fixed Benachrichtigungseinstellungen & Paramètres de confidentialité et de sécurité",
          "- Verified checksum: sha256:b259473bcf8098aa071655e9ae7192ff089990dc5f2aa6894353e53e6674525a_Whisp2-2.14.0-beta.3-aarch64.dmg",
          "- Literal escaping test: <script>alert(1)</script> &amp; **bold**",
          "- Thanks to Aleksandra Wiśniewska-Kowalczyk, Đặng Thị Ngọc Hân, 王秀英, and نور الهدى عبد الرحمن",
          "- Full diff: https://example.com/workspaces/acme/projects/q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved",
        ].join("\n"),
        published_at: "2026-12-06T23:16:07Z",
        zip_download_url:
          "https://example.com/releases/download/v2.14.0-beta.3/Whisp2.app.zip",
        sha256_url:
          "https://example.com/releases/download/v2.14.0-beta.3/SHA256SUMS",
        can_auto_update: true,
      },
      updateInstallError:
        'Downloaded app failed Developer ID signature verification: =anchor apple generic and identifier "com.whisp2.app" and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "95865DATRD" at /Users/aleksandra.wisniewska-kowalczyk/Library/Caches/com.whisp2.app/updates/Whisp2-2.14.0-beta.3+build.99421.app',
      history: [
        {
          id: "w-1",
          text: LONG_DICTATED_ESSAY,
          source_app: "Microsoft Visual Studio Code — Insiders (Remote SSH)",
          provider: "local_whisper",
          word_count: 1284,
          char_count: LONG_DICTATED_ESSAY.length,
          created_at: new Date().toISOString(),
        },
        {
          id: "w-2",
          text: "Ok",
          source_app: "Đặng Thị Ngọc Hân — Mail",
          provider: "parakeet",
          word_count: 1,
          char_count: 2,
          created_at: "2027-01-15T10:30:00Z",
        },
        {
          id: "w-3",
          text: "نور الهدى عبد الرحمن: يرجى مراجعة التقرير قبل نهاية اليوم https://example.org/docs/q4-review",
          source_app: null,
          provider: "gemini",
          word_count: 11,
          char_count: 91,
          created_at: "1970-01-01T00:00:00Z",
        },
        {
          id: "w-4",
          text: "<script>alert(1)</script> &amp; **bold** — Seán O'Brien-Ó Súilleabháin emailed bartholomew.fitzgerald@northwind-industries-holdings.example.com",
          source_app: "Slack",
          provider: "groq",
          word_count: 12,
          char_count: 145,
          created_at: "not-a-date",
        },
        {
          id: "w-5",
          text: "Đặng Thị Ngọc Hân reviewed Benachrichtigungseinstellungen with 王秀英 and 👩🏽‍💻 Priya on 🦊 Fox",
          source_app: "Benachrichtigungseinstellungen.app",
          provider: "open_a_i",
          word_count: 15,
          char_count: 94,
          created_at: "2025-12-31T23:30:00-08:00",
        },
        {
          id: "w-6",
          text: "",
          source_app: "",
          provider: "local_whisper",
          word_count: 0,
          char_count: 0,
          created_at: "2026-11-20T08:15:00Z",
        },
        {
          id: "w-7",
          text: "Line one\nLine two",
          source_app: "Notes",
          provider: "local_whisper",
          word_count: 4,
          char_count: 17,
          created_at: "2026-12-01T14:00:00Z",
        },
        {
          id: "w-8",
          text: "bartholomew.fitzgerald@northwind-industries-holdings.example.com/IMG_20250914_183022_HDR_portrait_edited_edited.HEIC/9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f/Benachrichtigungseinstellungen/ParametresDeConfidentialiteEtDeSecurite",
          source_app:
            "com.northwind.industries.holdings.enterprise.workspace.client.macos",
          provider: "groq",
          word_count: 1000000,
          char_count: 226,
          created_at: "2026-12-05T19:45:00Z",
        },
        {
          id: "w-9",
          text: "Same sentence dictated twice",
          source_app: "🦊 Fox Notes",
          provider: "local_whisper",
          word_count: 4,
          char_count: 28,
          created_at: "2021-03-14T09:26:53Z",
        },
        {
          id: "w-10",
          text: "Same sentence dictated twice",
          source_app: "🦊 Fox Notes",
          provider: "local_whisper",
          word_count: 4,
          char_count: 28,
          created_at: "2021-03-14T09:26:53Z",
        },
      ],
      dictionary: [
        {
          from: "northwind industries holdings example dot com",
          to: "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
        },
        {
          from: "aleksandra",
          to: "Aleksandra Wiśniewska-Kowalczyk",
        },
        {
          from: "dang thi",
          to: "Đặng Thị Ngọc Hân",
        },
        {
          from: "benachrichtigung",
          to: "Benachrichtigungseinstellungen",
        },
        {
          from: "empty replacement phrase",
          to: "",
        },
        {
          from: "نور",
          to: "نور الهدى عبد الرحمن",
        },
        {
          from: "<script>alert(1)</script>",
          to: "&amp; **bold**",
        },
        {
          from: "a",
          to: "b",
        },
        {
          from: "Paramètres de confidentialité et de sécurité pour les utilisateurs professionnels de Northwind Industries Holdings Corp.",
          to: "Senior Product Design Engineer, Platform Infrastructure — Q3 Board Deck (revised) v12 [approved by legal] Northwind Corp",
        },
      ],
      models: [
        {
          name: "tiny.en",
          filename: "ggml-tiny.en.bin",
          size_mb: 1,
          description: "Minimal quantized test model",
        },
        {
          name: "distil-whisper-large-v3-turbo-multilingual-q8_0-enterprise",
          filename:
            "Q3-Board-Deck-whisper-large-v3-turbo-q5_0-FINAL-v12.bin",
          size_mb: 12840,
          description:
            "On-device Metal GPU · Đặng Thị Ngọc Hân & Benachrichtigungseinstellungen · Paramètres de confidentialité et de sécurité",
        },
        {
          name: "large-v3-turbo",
          filename: "ggml-large-v3-turbo.bin",
          size_mb: 1600,
          description: "Best accuracy",
        },
      ],
      downloadedModels: [
        "tiny.en",
        "distil-whisper-large-v3-turbo-multilingual-q8_0-enterprise",
      ],
      parakeetModels: [
        {
          name: "parakeet-tdt-0.6b-v3-int8-multilingual-european-enterprise",
          filename: "parakeet-tdt-0.6b-v3-int8",
          size_mb: 1284,
          description:
            "On-device ONNX runtime with stacked diacritics Đặng Thị Ngọc Hân and long Benachrichtigungseinstellungen metadata",
        },
      ],
      downloadedParakeetModels: [
        "parakeet-tdt-0.6b-v3-int8-multilingual-european-enterprise",
      ],
      inputDevices: worstDevices,
      apiKeys: {
        openai_api_key: "••••••••",
        groq_api_key: "••••••••",
        gemini_api_key: "••••••••",
      },
      permissions: {
        microphone: false,
        accessibility: true,
        inputMonitoring: false,
      },
      desktopLog: [
        "2026-12-06T23:16:07Z INFO whisp::updater: checking https://api.github.com/repos/amirsalaar/whisp2/releases/latest?ref=9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f",
        "2026-12-06T23:16:08Z WARN whisp::audio: device 'Universal Audio Apollo Twin X Quad Thunderbolt 3 (Built-in Line In / Preamp 1-2)' sample rate 192000Hz -> resampling to 16000Hz",
        "2026-12-06T23:16:12Z INFO whisp::pipeline: transcribed 1284 words (Đặng Thị Ngọc Hân / نور الهدى عبد الرحمن / 王秀英 / 👩🏽‍💻 Priya)",
      ].join("\n"),
      iosLog:
        "2026-12-06T23:16:07Z WARN ios: https://example.com/workspaces/acme/projects/q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved\n",
    };
  }

  // default: "demo"
  return {
    config: {
      provider: "parakeet",
      recording_mode: "press_and_hold",
      hotkey: "right_command",
      openai_api_url: "https://api.openai.com/v1/audio/transcriptions",
      openai_model: "whisper-1",
      groq_api_url: "https://api.groq.com/openai/v1/audio/transcriptions",
      groq_model: "whisper-large-v3-turbo",
      gemini_model: "gemini-3.5-transcribe",
      play_completion_sound: true,
      save_history: true,
      show_hud: true,
      language: null,
      max_history_entries: 500,
      local_whisper_model_path: "ggml-base.en.bin",
      parakeet_model_path: "parakeet-tdt-0.6b-v3-int8",
      input_device: null,
      hud_position: null,
      auto_check_updates: true,
    },
    appVersion: "1.10.1",
    pendingUpdate: {
      current_version: "1.10.1",
      latest_version: "1.10.2",
      release_url: "https://example.com/whisp2/releases/tag/v1.10.2",
      release_notes:
        "- Improved Parakeet startup speed\n- Minor Liquid Glass polish",
      published_at: "2026-12-06T18:00:00Z",
      zip_download_url: "https://example.com/whisp2/Whisp2.app.zip",
      sha256_url: "https://example.com/whisp2/SHA256SUMS",
      can_auto_update: true,
    },
    updateInstallError: null,
    history: [
      {
        id: "d-1",
        text: "Let's ship the release notes this afternoon after the CI build finishes.",
        source_app: "Slack",
        provider: "parakeet",
        word_count: 12,
        char_count: 72,
        created_at: "2026-12-06T22:45:00Z",
      },
      {
        id: "d-2",
        text: "Pick up coffee beans and oat milk on the way home.",
        source_app: "Notes",
        provider: "parakeet",
        word_count: 11,
        char_count: 50,
        created_at: "2026-12-06T21:10:00Z",
      },
      {
        id: "d-3",
        text: "Thanks for the quick review, merging now.",
        source_app: "GitHub",
        provider: "groq",
        word_count: 7,
        char_count: 41,
        created_at: "2026-12-06T19:05:00Z",
      },
    ],
    dictionary: [
      { from: "whisp rs", to: "whisp-rs" },
      { from: "parakeet", to: "Parakeet" },
      { from: "tauri", to: "Tauri" },
    ],
    models: DEMO_MODELS,
    downloadedModels: ["base.en"],
    parakeetModels: DEMO_PARAKEET,
    downloadedParakeetModels: ["parakeet-tdt-0.6b-v3-int8"],
    inputDevices: ["MacBook Pro Microphone", "AirPods Pro"],
    apiKeys: {
      openai_api_key: "••••••••",
      groq_api_key: "••••••••",
      gemini_api_key: null,
    },
    permissions: {
      microphone: true,
      accessibility: true,
      inputMonitoring: true,
    },
    desktopLog:
      "2026-12-06T22:45:00Z INFO whisp: transcribed 72 chars\n2026-12-06T22:46:12Z INFO whisp: update check found v1.10.2\n",
    iosLog: "2026-12-06T22:45:00Z INFO ios: transcribed 72 chars\n",
  };
}
