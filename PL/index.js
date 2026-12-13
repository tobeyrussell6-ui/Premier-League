
require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  MessageFlags,
  PermissionFlagsBits,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType
} = require("discord.js");

const Database = require("better-sqlite3");
const fs = require("node:fs");
const path = require("node:path");

// ==========================================
// CONFIGURATION
// ==========================================

const CFG = {
  name: "Premier League",
  colour: 0x3A003D,
  timezone: "Europe/London",
  pollInterval: 60_000,
  maxHistory: 24,
  rosterCacheTime: 10 * 60 * 1000
};

const TOKEN = process.env.TOKEN;
const CLIENT_ID = process.env.CLIENT;
const GROQ_KEY = process.env.GROQ;

const GROQ_MODEL = "openai/gpt-oss-120b";

if (!TOKEN || !CLIENT_ID) {
  console.error("Missing TOKEN or CLIENT environment variable.");
  process.exit(1);
}

// ==========================================
// DATABASE
// ==========================================

const DATA_FILE = path.join(__dirname, "premier-league-data.json");
const DB_FILE = path.join(__dirname, "premier-league.sqlite");

const db = new Database(DB_FILE);

db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    thread_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS conversation_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS conversation_thread_idx
  ON conversation_messages(thread_id, id);
`);

const database = {
  settings: {},
  posts: {}
};

function loadDatabase() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(
        fs.readFileSync(DATA_FILE, "utf8")
      );

      database.settings = parsed.settings || {};
      database.posts = parsed.posts || {};
    }
  } catch (error) {
    console.error("Settings database error:", error);
  }
}

function saveDatabase() {
  const temporaryFile = `${DATA_FILE}.tmp`;

  try {
    fs.writeFileSync(
      temporaryFile,
      JSON.stringify(database, null, 2),
      "utf8"
    );

    fs.renameSync(temporaryFile, DATA_FILE);
  } catch (error) {
    console.error("Settings save error:", error);
  }
}

function getSetting(guildId) {
  return database.settings[guildId] || null;
}

function saveSetting(guildId, channelId, modules) {
  database.settings[guildId] = {
    channel_id: channelId,
    modules
  };

  saveDatabase();
}

function getPost(guildId, type) {
  return database.posts[`${guildId}_${type}`] || null;
}

function savePost(guildId, type, channelId, messageId) {
  database.posts[`${guildId}_${type}`] = {
    channel_id: channelId,
    message_id: messageId
  };

  saveDatabase();
}

function getSession(guildId, userId) {
  return db.prepare(`
    SELECT * FROM sessions
    WHERE guild_id = ? AND user_id = ?
  `).get(guildId, userId);
}

function getSessionByThread(threadId) {
  return db.prepare(`
    SELECT * FROM sessions
    WHERE thread_id = ?
  `).get(threadId);
}

function createSession(guildId, userId, threadId) {
  db.prepare(`
    INSERT INTO sessions
    (guild_id, user_id, thread_id, created_at)
    VALUES (?, ?, ?, ?)
  `).run(guildId, userId, threadId, Date.now());
}

function endSession(guildId, userId) {
  const session = getSession(guildId, userId);

  if (!session) return null;

  db.prepare(`
    DELETE FROM conversation_messages
    WHERE thread_id = ?
  `).run(session.thread_id);

  db.prepare(`
    DELETE FROM sessions
    WHERE guild_id = ? AND user_id = ?
  `).run(guildId, userId);

  return session;
}

function addConversationMessage(threadId, role, content) {
  db.prepare(`
    INSERT INTO conversation_messages
    (thread_id, role, content, created_at)
    VALUES (?, ?, ?, ?)
  `).run(threadId, role, content, Date.now());

  db.prepare(`
    DELETE FROM conversation_messages
    WHERE thread_id = ?
    AND id NOT IN (
      SELECT id FROM conversation_messages
      WHERE thread_id = ?
      ORDER BY id DESC
      LIMIT ?
    )
  `).run(threadId, threadId, CFG.maxHistory);
}

function getConversationHistory(threadId) {
  return db.prepare(`
    SELECT role, content
    FROM conversation_messages
    WHERE thread_id = ?
    ORDER BY id DESC
    LIMIT ?
  `).all(threadId, CFG.maxHistory)
    .reverse();
}

loadDatabase();

// ==========================================
// DISCORD CLIENT
// ==========================================

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

client.on("error", error => {
  console.error("Discord client error:", error);
});

// ==========================================
// ESPN FOOTBALL DATA
// ==========================================

const ESPN = {
  scoreboard:
    "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard",

  standings:
    "https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings",

  teams:
    "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/teams"
};

async function fetchJSON(url) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "PremierLeagueDiscordBot/4.0",
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`ESPN HTTP ${response.status}: ${url}`);
  }

  return response.json();
}

async function getMatches() {
  const data = await fetchJSON(ESPN.scoreboard);

  return (data.events || []).map(getMatchData);
}

async function getStandings() {
  return fetchJSON(ESPN.standings);
}

async function getTeams() {
  const data = await fetchJSON(ESPN.teams);

  return data.sports?.[0]?.leagues?.[0]?.teams || [];
}

function normalizeAthletes(data) {
  if (!Array.isArray(data)) return [];

  return data.flatMap(group => {
    if (group.athlete) return [group.athlete];

    if (Array.isArray(group.items)) {
      return group.items;
    }

    return [group];
  }).filter(player => player && player.id);
}

const rosterCache = new Map();

async function getTeamRoster(teamId) {
  const cached = rosterCache.get(String(teamId));

  if (cached && Date.now() - cached.time < CFG.rosterCacheTime) {
    return cached.data;
  }

  const data = await fetchJSON(
    `${ESPN.teams}/${encodeURIComponent(teamId)}/roster`
  );

  const athletes = normalizeAthletes(data.athletes || []);

  const result = {
    athletes,
    raw: data
  };

  rosterCache.set(String(teamId), {
    time: Date.now(),
    data: result
  });

  return result;
}

// ==========================================
// UTILITIES
// ==========================================

function clean(value) {
  return String(value ?? "Unknown")
    .replace(/[`*_~|]/g, "")
    .slice(0, 180);
}

function londonTime(date) {
  if (!date) return "Unavailable";

  const parsed = new Date(date);

  if (Number.isNaN(parsed.getTime())) {
    return "Unavailable";
  }

  return new Intl.DateTimeFormat("en-GB", {
    timeZone: CFG.timezone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(parsed);
}

function getMatchStatus(event) {
  const status = event.status;

  if (!status) return "Scheduled";
  if (status.type?.completed) return "Full Time";

  if (status.type?.state === "in") {
    return status.displayClock
      ? `${status.displayClock} · Live`
      : "Live";
  }

  return status.type?.detail ||
    status.type?.description ||
    "Scheduled";
}

function getMatchData(event) {
  const competition = event.competitions?.[0] || {};
  const competitors = competition.competitors || [];

  const home = competitors.find(
    team => team.homeAway === "home"
  );

  const away = competitors.find(
    team => team.homeAway === "away"
  );

  return {
    id: event.id,
    home: clean(home?.team?.displayName),
    away: clean(away?.team?.displayName),
    homeScore: home?.score ?? "-",
    awayScore: away?.score ?? "-",
    status: getMatchStatus(event),
    date: londonTime(event.date),
    stadium: clean(
      competition.venue?.fullName || "Not provided"
    ),
    live: event.status?.type?.state === "in",
    completed: Boolean(event.status?.type?.completed)
  };
}

function extractStandings(data) {
  let entries = [];

  function search(node) {
    if (!node || typeof node !== "object" || entries.length) return;

    if (node.standings?.entries) {
      entries = node.standings.entries;
      return;
    }

    if (node.entries && Array.isArray(node.entries)) {
      if (node.entries.some(entry => entry.team)) {
        entries = node.entries;
        return;
      }
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === "object") {
        search(value);
      }
    }
  }

  search(data);

  return entries.map(entry => {
    const stats = {};

    for (const stat of entry.stats || []) {
      stats[stat.name] = stat.value;
    }

    return {
      name: entry.team?.displayName || "Unknown",
      played: stats.gamesPlayed ?? "-",
      won: stats.wins ?? "-",
      drawn: stats.ties ?? "-",
      lost: stats.losses ?? "-",
      goalsFor: stats.pointsFor ?? "-",
      goalsAgainst: stats.pointsAgainst ?? "-",
      points: stats.points ?? "-",
      gd: stats.pointDifferential ?? "-"
    };
  });
}

function getModules(setting) {
  const allowed = ["matches", "table", "fixtures"];

  if (!Array.isArray(setting?.modules)) {
    return ["matches"];
  }

  return setting.modules.filter(module =>
    allowed.includes(module)
  );
}

// ==========================================
// COMPONENTS V2
// ==========================================

function componentMessage(title, description, lines = []) {
  const container = new ContainerBuilder()
    .setAccentColor(CFG.colour)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${title}\n${description}`
      )
    );

  for (const line of lines) {
    container.addSeparatorComponents(
      new SeparatorBuilder()
    );

    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(line)
    );
  }

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2
  };
}

// ==========================================
// GROQ FOOTBALL INTELLIGENCE
// ==========================================

async function askGroq(question, context = "", history = []) {
  if (!GROQ_KEY) {
    throw new Error("GROQ environment variable is missing.");
  }

  const messages = [
    {
      role: "system",
      content:
        "You are the Premier League Football Intelligence Assistant. " +
        "You specialise in Premier League clubs, players, managers, " +
        "matches, tactics, football rules, statistics and history. " +
        "Use supplied football data as the factual source. " +
        "Never invent live scores, player statistics, league positions, " +
        "transfers or other current information. " +
        "Clearly distinguish confirmed facts from analysis or opinion. " +
        "If the supplied data does not contain an answer, say so. " +
        "Use clear Discord-friendly Markdown. " +
        "Do not use excessive headings or unnecessary filler."
    }
  ];

  if (context) {
    messages.push({
      role: "system",
      content: `Verified football information:\n${context}`
    });
  }

  for (const item of history) {
    if (
      ["user", "assistant"].includes(item.role) &&
      typeof item.content === "string"
    ) {
      messages.push({
        role: item.role,
        content: item.content
      });
    }
  }

  messages.push({
    role: "user",
    content: question
  });

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages,
        temperature: 0.4,
        max_completion_tokens: 1800
      }),
      signal: AbortSignal.timeout(35000)
    }
  );

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const reason =
      data.error?.message ||
      `Groq HTTP ${response.status}`;

    console.error("Groq error:", reason);

    throw new Error(`Groq API error: ${reason}`);
  }

  const answer = data.choices?.[0]?.message?.content;

  if (!answer || typeof answer !== "string") {
    throw new Error("Groq returned an empty response.");
  }

  return answer.trim();
}

async function sendAIMessage(interaction, title, question, context) {
  const answer = await askGroq(question, context);

  await interaction.editReply(
    componentMessage(title, answer.slice(0, 4000))
  );
}

// ==========================================
// MATCH CENTRE
// ==========================================

async function getMatchFeed(matches) {
  if (!matches.length) {
    return componentMessage(
      "Premier League Match Centre",
      "There are currently no fixtures listed."
    );
  }

  const lines = matches.slice(0, 8).map(match => [
    `### ${match.home} vs ${match.away}`,
    `## ${match.homeScore} - ${match.awayScore}`,
    `Status: ${match.status}`,
    `Kick-off: ${match.date}`,
    `Stadium: ${match.stadium}`
  ].join("\n"));

  return componentMessage(
    "Premier League Match Centre",
    `Live scores and fixtures\nLast updated: ${new Date().toLocaleTimeString(
      "en-GB",
      { timeZone: CFG.timezone }
    )}`,
    lines
  );
}

function getFixtureFeed(matches) {
  const upcoming = matches.filter(match =>
    !match.live && !match.completed
  );

  return componentMessage(
    "Premier League Fixtures",
    "Scheduled Premier League matches.",
    upcoming.length
      ? upcoming.slice(0, 8).map(match => [
          `### ${match.home} vs ${match.away}`,
          `Kick-off: ${match.date}`,
          `Stadium: ${match.stadium}`
        ].join("\n"))
      : ["No upcoming fixtures are currently listed."]
  );
}

function getTableMessage(rows) {
  const lines = rows.slice(0, 20).map((team, index) =>
    `**${index + 1}. ${clean(team.name)}**\n` +
    `P: ${team.played} | W: ${team.won} | D: ${team.drawn} | L: ${team.lost}\n` +
    `GD: ${team.gd} | Points: ${team.points}`
  );

  return componentMessage(
    "Premier League Table",
    "Current league standings.",
    lines.length
      ? lines
      : ["League standings are currently unavailable."]
  );
}

// ==========================================
// PLAYER SEARCH
// ==========================================

async function findPlayer(name, teams) {
  const target = name.trim().toLowerCase();

  // Search cached rosters first.
  for (const item of teams) {
    const team = item.team;
    if (!team?.id) continue;

    const cached = rosterCache.get(String(team.id));

    if (cached) {
      const player = cached.data.athletes.find(
        athlete =>
          athlete.displayName?.toLowerCase() === target
      );

      if (player) {
        return {
          player,
          club: team.displayName
        };
      }
    }
  }

  // Fetch in small batches to avoid excessive requests.
  for (let i = 0; i < teams.length; i += 5) {
    const batch = teams.slice(i, i + 5);

    const results = await Promise.all(
      batch.map(async item => {
        const team = item.team;
        if (!team?.id) return null;

        try {
          const roster = await getTeamRoster(team.id);

          const player = roster.athletes.find(
            athlete =>
              athlete.displayName?.toLowerCase() === target
          );

          return player
            ? { player, club: team.displayName }
            : null;
        } catch (error) {
          console.error(
            `Roster lookup failed for ${team.displayName}:`,
            error.message
          );

          return null;
        }
      })
    );

    const found = results.find(Boolean);
    if (found) return found;
  }

  return null;
}

// ==========================================
// SLASH COMMANDS
// ==========================================

const commands = [
  new SlashCommandBuilder()
    .setName("setup")
    .setDescription("Configure the Premier League bot")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption(option =>
      option.setName("channel")
        .setDescription("Automatic updates channel")
        .addChannelTypes(
          ChannelType.GuildText,
          ChannelType.GuildAnnouncement
        )
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("matches")
    .setDescription("View Premier League fixtures and scores"),

  new SlashCommandBuilder()
    .setName("table")
    .setDescription("View the Premier League table"),

  new SlashCommandBuilder()
    .setName("team")
    .setDescription("View a Premier League team")
    .addStringOption(option =>
      option.setName("name")
        .setDescription("Team name")
        .setRequired(true)
        .setAutocomplete(true)
    ),

  new SlashCommandBuilder()
    .setName("player")
    .setDescription("Find a Premier League player")
    .addStringOption(option =>
      option.setName("name")
        .setDescription("Player name")
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("ask")
    .setDescription("Start or manage your private football AI conversation")
];

// ==========================================
// COMMAND REGISTRATION
// ==========================================

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(TOKEN);

  await rest.put(
    Routes.applicationCommands(CLIENT_ID),
    {
      body: commands.map(command => command.toJSON())
    }
  );

  console.log("Exactly six global commands registered.");
}

// ==========================================
// AUTOMATIC MESSAGE MANAGEMENT
// ==========================================

async function getOrCreatePost(guild, type, payload) {
  const setting = getSetting(guild.id);
  if (!setting) return;

  const channel = await guild.channels.fetch(
    setting.channel_id
  ).catch(error => {
    console.error("Channel fetch failed:", error.message);
    return null;
  });

  if (
    !channel ||
    !channel.isTextBased() ||
    !channel.messages
  ) {
    console.error(`Invalid update channel in ${guild.name}.`);
    return;
  }

  const existing = getPost(guild.id, type);

  if (existing && existing.channel_id === channel.id) {
    const oldMessage = await channel.messages.fetch(
      existing.message_id
    ).catch(() => null);

    if (oldMessage) {
      await oldMessage.edit(payload);
      return;
    }
  }

  const message = await channel.send(payload);

  savePost(
    guild.id,
    type,
    channel.id,
    message.id
  );
}

// ==========================================
// AUTOMATIC UPDATER
// ==========================================

let updateRunning = false;

async function updateAllGuilds() {
  if (updateRunning) return;

  updateRunning = true;

  try {
    const configurations = [];

    for (const guild of client.guilds.cache.values()) {
      const setting = getSetting(guild.id);
      if (!setting) continue;

      configurations.push({
        guild,
        modules: getModules(setting)
      });
    }

    if (!configurations.length) return;

    const needsMatches = configurations.some(item =>
      item.modules.includes("matches") ||
      item.modules.includes("fixtures")
    );

    const needsTable = configurations.some(item =>
      item.modules.includes("table")
    );

    let matches = [];
    let standings = [];

    if (needsMatches) {
      try {
        matches = await getMatches();
      } catch (error) {
        console.error("Match update failed:", error.message);
      }
    }

    if (needsTable) {
      try {
        const data = await getStandings();
        standings = extractStandings(data);
      } catch (error) {
        console.error("Table update failed:", error.message);
      }
    }

    for (const item of configurations) {
      const { guild, modules } = item;

      try {
        if (modules.includes("matches")) {
          await getOrCreatePost(
            guild,
            "matches",
            await getMatchFeed(matches)
          );
        }

        if (modules.includes("fixtures")) {
          await getOrCreatePost(
            guild,
            "fixtures",
            getFixtureFeed(matches)
          );
        }

        if (modules.includes("table")) {
          await getOrCreatePost(
            guild,
            "table",
            getTableMessage(standings)
          );
        }
      } catch (error) {
        console.error(`Update failed in ${guild.name}:`, error);
      }
    }
  } finally {
    updateRunning = false;
  }
}

// ==========================================
// ERROR HANDLING
// ==========================================

async function sendError(interaction, error) {
  console.error(
    `[${interaction.commandName || interaction.customId || "EVENT"}]`,
    error
  );

  let message = "The operation failed. Check the bot logs for details.";

  if (error.message?.includes("Groq API error:")) {
    message = "The football AI encountered an API error. Please try again later.";
  } else if (
    error.name === "TimeoutError" ||
    error.name === "AbortError"
  ) {
    message = "The request timed out. Please try again.";
  } else if (error.message?.includes("ESPN HTTP")) {
    message = "Football data is temporarily unavailable. Please try again.";
  }

  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({
        content: message,
        flags: MessageFlags.Ephemeral
      });
    } else {
      await interaction.reply({
        content: message,
        flags: MessageFlags.Ephemeral
      });
    }
  } catch (replyError) {
    console.error("Error response failed:", replyError);
  }
}

// ==========================================
// ASK BUTTONS
// ==========================================

function askButtons(userId, hasSession) {
  const row = new ActionRowBuilder();

  if (!hasSession) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`ask:start:${userId}`)
        .setLabel("Start Conversation")
        .setStyle(ButtonStyle.Success)
    );
  } else {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`ask:continue:${userId}`)
        .setLabel("Continue Conversation")
        .setStyle(ButtonStyle.Primary),

      new ButtonBuilder()
        .setCustomId(`ask:end:${userId}`)
        .setLabel("End Conversation")
        .setStyle(ButtonStyle.Danger)
    );
  }

  return row;
}

async function handleAskButton(interaction) {
  const [, action, ownerId] = interaction.customId.split(":");

  if (interaction.user.id !== ownerId) {
    await interaction.reply({
      content: "These conversation controls belong to another user.",
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  const guildId = interaction.guildId;
  const userId = interaction.user.id;

  let session = getSession(guildId, userId);

  if (action === "start") {
    if (session) {
      await interaction.update({
        content: "You already have an active conversation.",
        components: [askButtons(userId, true)]
      });
      return;
    }

    await interaction.deferUpdate();

    const parent = interaction.channel;

    if (
      !parent ||
      !parent.threads ||
      ![
        ChannelType.GuildText,
        ChannelType.GuildAnnouncement
      ].includes(parent.type)
    ) {
      await interaction.editReply({
        content: "I cannot create a private thread in this channel. Please use /ask in a standard text channel.",
        components: []
      });
      return;
    }

    const thread = await parent.threads.create({
      name: `Football AI - ${interaction.user.username}`,
      type: ChannelType.PrivateThread,
      invitable: false,
      autoArchiveDuration: 1440,
      reason: `Private football AI conversation for ${userId}`
    });

    try {
      await thread.members.add(userId);
    } catch (error) {
      await thread.delete().catch(() => {});
      throw new Error(
        `Could not add conversation owner to private thread: ${error.message}`
      );
    }

    createSession(guildId, userId, thread.id);

    await thread.send({
      content:
        `Welcome to your private Premier League AI conversation, <@${userId}>.\n\n` +
        `You can now send normal messages in this thread. ` +
        `I'll remember the conversation as it develops.\n\n` +
        `Use /ask again to manage your session.`
    });

    await interaction.editReply({
      content: `Your conversation has been created: <#${thread.id}>\n\nYou can now chat normally inside your private thread.`,
      components: []
    });

    return;
  }

  if (!session) {
    await interaction.update({
      content: "You don't have an active conversation. Run /ask to start one.",
      components: []
    });
    return;
  }

  if (action === "continue") {
    const thread = await client.channels.fetch(
      session.thread_id
    ).catch(() => null);

    if (!thread) {
      endSession(guildId, userId);

      await interaction.update({
        content: "Your previous conversation is no longer available. Run /ask to start a new one.",
        components: []
      });
      return;
    }

    if (thread.archived) {
      await thread.setArchived(false);
    }

    await thread.members.add(userId).catch(() => {});

    await interaction.update({
      content: `Your conversation is ready: <#${thread.id}>`,
      components: []
    });

    return;
  }

  if (action === "end") {
    const ended = endSession(guildId, userId);

    if (!ended) {
      await interaction.update({
        content: "You don't have an active conversation.",
        components: []
      });
      return;
    }

    const thread = await client.channels.fetch(
      ended.thread_id
    ).catch(() => null);

    if (thread?.isThread()) {
      await thread.setArchived(true).catch(error => {
        console.error("Thread archive failed:", error);
      });
    }

    await interaction.update({
      content: "Your conversation has ended. Your conversation memory has been cleared. Run /ask whenever you want to start a new conversation.",
      components: []
    });
  }
}

// ==========================================
// CONTINUOUS CONVERSATION LISTENER
// ==========================================

const processingThreads = new Set();

client.on("messageCreate", async message => {
  try {
    if (message.author.bot) return;
    if (!message.guild || !message.channel.isThread()) return;

    const threadId = message.channel.id;
    const session = getSessionByThread(threadId);

    if (!session) return;

    // Only the conversation owner can use this AI session.
    if (message.author.id !== session.user_id) {
      console.warn(
        `Rejected non-owner message in private thread ${threadId}.`
      );
      return;
    }

    if (processingThreads.has(threadId)) {
      await message.reply(
        "I'm still processing your previous message. Please wait a moment."
      );
      return;
    }

    processingThreads.add(threadId);

    try {
      await message.channel.sendTyping();

      const question = message.content.trim();

      if (!question) {
        await message.reply("Please send a text question.");
        return;
      }

      addConversationMessage(threadId, "user", question);

      const history = getConversationHistory(threadId);

      const answer = await askGroq(
        question,
        "The user is having an ongoing personal Premier League football conversation. Maintain context from the conversation history. Do not invent live football information.",
        history.slice(0, -1)
      );

      addConversationMessage(threadId, "assistant", answer);

      // Discord message limit is 2000 characters.
      const chunks = answer.match(/[\s\S]{1,1900}/g) || [];

      for (const chunk of chunks) {
        await message.channel.send({
          content: chunk,
          allowedMentions: { parse: [] }
        });
      }
    } catch (error) {
      console.error("Conversation error:", error);

      await message.reply(
        "I couldn't process that message. Please try again."
      ).catch(() => {});
    } finally {
      processingThreads.delete(threadId);
    }
  } catch (error) {
    console.error("Message listener error:", error);
  }
});

// ==========================================
// INTERACTIONS
// ==========================================

client.on("interactionCreate", async interaction => {
  try {
    // BUTTONS

    if (interaction.isButton()) {
      if (interaction.customId.startsWith("ask:")) {
        await handleAskButton(interaction);
      }
      return;
    }

    // TEAM AUTOCOMPLETE

    if (interaction.isAutocomplete()) {
      if (interaction.commandName !== "team") return;

      try {
        const teams = await getTeams();
        const focused = interaction.options
          .getFocused()
          .toLowerCase();

        const choices = teams
          .map(item => item.team)
          .filter(team =>
            team?.displayName?.toLowerCase().includes(focused)
          )
          .slice(0, 25)
          .map(team => ({
            name: team.displayName.slice(0, 100),
            value: team.displayName.slice(0, 100)
          }));

        await interaction.respond(choices);
      } catch (error) {
        console.error("Autocomplete failed:", error);
        await interaction.respond([]).catch(() => {});
      }

      return;
    }

    // SETUP MODULE MENU

    if (interaction.isStringSelectMenu()) {
      if (!interaction.customId.startsWith("pl_modules:")) return;

      if (!interaction.guild) {
        await interaction.reply({
          content: "This menu must be used inside a server.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (!interaction.memberPermissions?.has(
        PermissionFlagsBits.ManageGuild
      )) {
        await interaction.reply({
          content: "You need Manage Server permission.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const channelId = interaction.customId.split(":")[1];

      const channel = await interaction.guild.channels.fetch(
        channelId
      ).catch(() => null);

      if (
        !channel ||
        ![
          ChannelType.GuildText,
          ChannelType.GuildAnnouncement
        ].includes(channel.type)
      ) {
        await interaction.reply({
          content: "The configured channel could not be found.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      saveSetting(
        interaction.guild.id,
        channel.id,
        interaction.values
      );

      await interaction.update({
        content: "Premier League modules have been updated.",
        components: []
      });

      await updateAllGuilds();
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    if (!interaction.guild) {
      await interaction.reply({
        content: "This command can only be used inside a server.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const command = interaction.commandName;

    // ======================================
    // SETUP
    // ======================================

    if (command === "setup") {
      if (!interaction.memberPermissions?.has(
        PermissionFlagsBits.ManageGuild
      )) {
        await interaction.reply({
          content: "You need Manage Server permission.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const channel = interaction.options.getChannel("channel");

      if (
        !channel ||
        ![
          ChannelType.GuildText,
          ChannelType.GuildAnnouncement
        ].includes(channel.type)
      ) {
        await interaction.reply({
          content: "Please select a valid text channel.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const previous = getModules(
        getSetting(interaction.guild.id)
      );

      const options = [
        {
          label: "Live Match Centre",
          value: "matches"
        },
        {
          label: "League Table",
          value: "table"
        },
        {
          label: "Upcoming Fixtures",
          value: "fixtures"
        }
      ];

      const menu = new StringSelectMenuBuilder()
        .setCustomId(`pl_modules:${channel.id}`)
        .setPlaceholder("Select enabled modules")
        .setMinValues(1)
        .setMaxValues(3)
        .addOptions(
          options.map(option => ({
            ...option,
            default: previous.includes(option.value)
          }))
        );

      await interaction.reply({
        content:
          `## Premier League Configuration\n\n` +
          `Updates channel: <#${channel.id}>\n\n` +
          `Select which modules you want enabled.`,
        components: [
          new ActionRowBuilder().addComponents(menu)
        ],
        flags: MessageFlags.Ephemeral
      });

      return;
    }

    // ======================================
    // ASK
    // ======================================

    if (command === "ask") {
      const session = getSession(
        interaction.guild.id,
        interaction.user.id
      );

      await interaction.reply({
        content: session
          ? "You already have an active football AI conversation. What would you like to do?"
          : "You don't have an active conversation. Would you like to start one?",
        components: [
          askButtons(interaction.user.id, Boolean(session))
        ],
        flags: MessageFlags.Ephemeral
      });

      return;
    }

    // ======================================
    // MATCHES
    // ======================================

    if (command === "matches") {
      await interaction.deferReply();

      const matches = await getMatches();

      if (!matches.length) {
        await interaction.editReply(
          componentMessage(
            "Premier League Match Centre",
            "No matches are currently listed by the football data provider."
          )
        );
        return;
      }

      const context = JSON.stringify(matches, null, 2);

      const question =
        "Analyse the supplied Premier League match data. " +
        "Summarise live matches, recent results and upcoming fixtures. " +
        "Only mention facts contained in the data.";

      await sendAIMessage(
        interaction,
        "Premier League Match Intelligence",
        question,
        context
      );

      return;
    }

    // ======================================
    // TABLE
    // ======================================

    if (command === "table") {
      await interaction.deferReply();

      const data = await getStandings();
      const rows = extractStandings(data);

      if (!rows.length) {
        await interaction.editReply(
          componentMessage(
            "Premier League Table",
            "League standings could not be retrieved."
          )
        );
        return;
      }

      const context = JSON.stringify(rows, null, 2);

      const question =
        "Explain the current Premier League table using the supplied standings. " +
        "Discuss the leading clubs, points differences and notable positions. " +
        "Do not invent statistics or positions.";

      await sendAIMessage(
        interaction,
        "Premier League Table Analysis",
        question,
        context
      );

      return;
    }

    // ======================================
    // TEAM
    // ======================================

    if (command === "team") {
      await interaction.deferReply();

      const name = interaction.options.getString("name");
      const teams = await getTeams();

      const match = teams
        .map(item => item.team)
        .find(team =>
          team?.displayName?.toLowerCase() === name.toLowerCase()
        );

      if (!match) {
        await interaction.editReply({
          content: "Team not found. Please select a Premier League club."
        });
        return;
      }

      const roster = await getTeamRoster(match.id);
      const athletes = roster.athletes;

      const squad = athletes.map(player => ({
        name: player.displayName,
        position: player.position?.displayName || "Unknown",
        nationality: player.citizenship || "Unknown",
        shirt: player.jersey || "Unknown"
      }));

      const context = JSON.stringify({
        club: match.displayName,
        abbreviation: match.abbreviation,
        location: match.location,
        squad
      }, null, 2);

      const question =
        `Give a detailed but concise profile of ${match.displayName}. ` +
        "Use the supplied squad data to discuss available players and positions. " +
        "Do not invent honours, managers, stadium details or statistics.";

      await sendAIMessage(
        interaction,
        match.displayName,
        question,
        context
      );

      return;
    }

    // ======================================
    // PLAYER
    // ======================================

    if (command === "player") {
      await interaction.deferReply();

      const name = interaction.options.getString("name");
      const teams = await getTeams();

      const result = await findPlayer(name, teams);

      if (!result) {
        await interaction.editReply({
          content: "Player not found in the available Premier League squad data. Check the spelling or try their full name."
        });
        return;
      }

      const player = result.player;

      const context = JSON.stringify({
        name: player.displayName,
        club: result.club,
        position: player.position?.displayName || "Unknown",
        nationality: player.citizenship || "Unknown",
        shirt_number: player.jersey || "Unknown",
        age: player.age || "Not supplied",
        date_of_birth: player.dateOfBirth || "Not supplied",
        height: player.displayHeight || "Not supplied",
        weight: player.displayWeight || "Not supplied"
      }, null, 2);

      const question =
        `Create a player profile for ${player.displayName}. ` +
        "Explain their club, position and the supplied profile details. " +
        "You may discuss general football context, but do not invent " +
        "goals, assists, appearances, injuries or transfer information. " +
        "Clearly state when statistics are not supplied.";

      await sendAIMessage(
        interaction,
        player.displayName,
        question,
        context
      );

      return;
    }

  } catch (error) {
    await sendError(interaction, error);
  }
});

// ==========================================
// STARTUP
// ==========================================

let updaterStarted = false;

client.once("ready", async () => {
  console.log("--------------------------------");
  console.log(`${client.user.tag} is online.`);
  console.log(`Serving ${client.guilds.cache.size} servers.`);
  console.log("Premier League Football Intelligence is running.");
  console.log("--------------------------------");

  try {
    await registerCommands();
  } catch (error) {
    console.error("Command registration failed:", error);
  }

  await updateAllGuilds();

  if (!updaterStarted) {
    updaterStarted = true;

    setInterval(() => {
      updateAllGuilds().catch(error => {
        console.error("Scheduled update failed:", error);
      });
    }, CFG.pollInterval);
  }
});

// ==========================================
// SERVER EVENTS
// ==========================================

client.on("guildCreate", guild => {
  console.log(`Added to server: ${guild.name}`);
});

client.on("guildDelete", guild => {
  console.log(`Removed from server: ${guild.name}`);
});

// ==========================================
// PROCESS ERRORS
// ==========================================

process.on("unhandledRejection", error => {
  console.error("Unhandled rejection:", error);
});

process.on("uncaughtException", error => {
  console.error("Uncaught exception:", error);
  process.exit(1);
});

// ==========================================
// LOGIN
// ==========================================

console.log("[STARTUP] Starting Premier League...");

client.login(TOKEN).catch(error => {
  console.error("Discord login failed:", error);
  process.exit(1);
});
