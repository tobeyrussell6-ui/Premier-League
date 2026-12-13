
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
  ChannelType
} = require("discord.js");

const Database = require("better-sqlite3");

// ==========================================
// CONFIGURATION
// ==========================================

const CFG = {
  name: "Premier League",
  colour: 0x3A003D,
  timezone: "Europe/London",
  pollInterval: 60_000
};

const GROQ_KEY = process.env.GROQ_API_KEY;
const GROQ_MODEL = "llama-3.3-70b-versatile";

const REQUIRED_ENV = [
  "DISCORD_TOKEN",
  "DISCORD_CLIENT_ID",
  "GROQ_API_KEY"
];

for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`Missing environment variable: ${key}`);
    process.exit(1);
  }
}

// ==========================================
// DISCORD CLIENT
// ==========================================

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

// ==========================================
// DATABASE
// ==========================================

// Keeping the existing database filename preserves
// your previously saved server configurations.

const db = new Database("matchday.sqlite");

db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    guild_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    modules TEXT NOT NULL DEFAULT '["matches"]'
  );

  CREATE TABLE IF NOT EXISTS posts (
    guild_id TEXT NOT NULL,
    post_type TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, post_type)
  );
`);

const getSetting = db.prepare(
  "SELECT * FROM settings WHERE guild_id = ?"
);

const saveSetting = db.prepare(`
  INSERT INTO settings (guild_id, channel_id, modules)
  VALUES (?, ?, ?)
  ON CONFLICT(guild_id) DO UPDATE SET
    channel_id = excluded.channel_id,
    modules = excluded.modules
`);

const getPost = db.prepare(`
  SELECT * FROM posts
  WHERE guild_id = ? AND post_type = ?
`);

const savePost = db.prepare(`
  INSERT INTO posts (guild_id, post_type, channel_id, message_id)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(guild_id, post_type) DO UPDATE SET
    channel_id = excluded.channel_id,
    message_id = excluded.message_id
`);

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
      "User-Agent": "PremierLeagueDiscordBot/2.1",
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`ESPN API error: ${response.status}`);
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

async function getTeamRoster(teamId) {
  return fetchJSON(`${ESPN.teams}/${teamId}/roster`);
}

// ==========================================
// UTILITIES
// ==========================================

function londonTime(date) {
  if (!date) return "Unavailable";

  return new Intl.DateTimeFormat("en-GB", {
    timeZone: CFG.timezone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date(date));
}

function clean(value) {
  return String(value ?? "Unknown")
    .replace(/[`*_~|]/g, "")
    .slice(0, 150);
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
// MATCH CENTRE
// ==========================================

function getMatchFeed(matches) {
  if (!matches.length) {
    return componentMessage(
      "Premier League Match Centre",
      "There are currently no fixtures listed."
    );
  }

  const lines = matches.map(match => [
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
      ? upcoming.map(match => [
          `### ${match.home} vs ${match.away}`,
          `Kick-off: ${match.date}`,
          `Stadium: ${match.stadium}`
        ].join("\n"))
      : ["No upcoming fixtures are currently listed."]
  );
}

// ==========================================
// LEAGUE TABLE
// ==========================================

function extractStandings(data) {
  const entries =
    data.children?.[0]?.standings?.entries ||
    data.standings?.entries ||
    [];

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
      points: stats.points ?? "-",
      gd: stats.pointDifferential ?? "-"
    };
  });
}

function getTableMessage(rows) {
  const lines = rows.map((team, index) =>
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
// GROQ AI
// ==========================================

async function askGroq(question) {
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
        messages: [
          {
            role: "system",
            content:
              "You are the Premier League Football Assistant. " +
              "Answer Premier League football questions clearly. " +
              "Never invent live scores, fixtures, transfers or statistics. " +
              "Explain when information may be out of date."
          },
          {
            role: "user",
            content: question
          }
        ],
        temperature: 0.5,
        max_tokens: 800
      }),
      signal: AbortSignal.timeout(30000)
    }
  );

  if (!response.ok) {
    throw new Error(`Groq error: ${response.status}`);
  }

  const data = await response.json();

  return data.choices?.[0]?.message?.content ||
    "I couldn't generate a response.";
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
        .addChannelTypes(ChannelType.GuildText)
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
    .setDescription("Ask the Premier League AI assistant")
    .addStringOption(option =>
      option.setName("question")
        .setDescription("Your football question")
        .setRequired(true)
    )
];

// ==========================================
// GLOBAL COMMAND REGISTRATION
// ==========================================

async function registerCommands() {
  const rest = new REST({ version: "10" })
    .setToken(process.env.DISCORD_TOKEN);

  await rest.put(
    Routes.applicationCommands(
      process.env.DISCORD_CLIENT_ID
    ),
    {
      body: commands.map(command => command.toJSON())
    }
  );

  console.log("Premier League commands registered.");
}

// ==========================================
// AUTOMATIC MESSAGE MANAGEMENT
// ==========================================

async function getOrCreatePost(guild, type, payload) {
  const setting = getSetting.get(guild.id);

  if (!setting) return;

  const channel = await guild.channels.fetch(
    setting.channel_id
  ).catch(() => null);

  if (!channel || !channel.isTextBased()) return;

  const existing = getPost.get(guild.id, type);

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

  savePost.run(
    guild.id,
    type,
    channel.id,
    message.id
  );
}

// ==========================================
// MULTI-SERVER UPDATER
// ==========================================

async function updateAllGuilds() {
  const guilds = client.guilds.cache;
  const configurations = [];

  for (const guild of guilds.values()) {
    const setting = getSetting.get(guild.id);

    if (!setting) continue;

    configurations.push({
      guild,
      setting,
      modules: JSON.parse(setting.modules)
    });
  }

  if (!configurations.length) return;

  const needsMatches = configurations.some(
    item =>
      item.modules.includes("matches") ||
      item.modules.includes("fixtures")
  );

  const needsTable = configurations.some(
    item => item.modules.includes("table")
  );

  let matches = [];
  let standings = [];

  try {
    if (needsMatches) {
      matches = await getMatches();
    }

    if (needsTable) {
      const data = await getStandings();
      standings = extractStandings(data);
    }
  } catch (error) {
    console.error("Football data update failed:", error.message);
    return;
  }

  for (const item of configurations) {
    const { guild, modules } = item;

    try {
      if (modules.includes("matches")) {
        await getOrCreatePost(
          guild,
          "matches",
          getMatchFeed(matches)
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
      console.error(
        `Update failed for ${guild.name}:`,
        error.message
      );
    }
  }
}

// ==========================================
// INTERACTIONS
// ==========================================

client.on("interactionCreate", async interaction => {
  try {
    // AUTOCOMPLETE
    if (interaction.isAutocomplete()) {
      if (interaction.commandName === "team") {
        const teams = await getTeams();

        const focused = interaction.options
          .getFocused()
          .toLowerCase();

        const choices = teams
          .map(item => item.team)
          .filter(team =>
            team.displayName.toLowerCase().includes(focused)
          )
          .slice(0, 25)
          .map(team => ({
            name: team.displayName,
            value: team.displayName
          }));

        await interaction.respond(choices);
      }

      return;
    }

    // MODULE SELECTION
    if (interaction.isStringSelectMenu()) {
      if (interaction.customId.startsWith("pl_modules:")) {
        if (!interaction.guild) return;

        const channelId = interaction.customId.split(":")[1];

        const channel = await interaction.guild.channels.fetch(
          channelId
        ).catch(() => null);

        if (!channel || !channel.isTextBased()) {
          await interaction.reply({
            content: "The configured channel could not be found.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        if (!interaction.memberPermissions?.has(
          PermissionFlagsBits.ManageGuild
        )) {
          await interaction.reply({
            content: "You need Manage Server permission to configure the bot.",
            flags: MessageFlags.Ephemeral
          });
          return;
        }

        saveSetting.run(
          interaction.guild.id,
          channel.id,
          JSON.stringify(interaction.values)
        );

        await interaction.update({
          content: "Premier League modules have been updated.",
          components: []
        });

        await updateAllGuilds();
      }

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

    // SETUP
    if (command === "setup") {
      if (!interaction.memberPermissions?.has(
        PermissionFlagsBits.ManageGuild
      )) {
        await interaction.reply({
          content: "You need Manage Server permission to configure the bot.",
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const channel = interaction.options.getChannel("channel");

      saveSetting.run(
        interaction.guild.id,
        channel.id,
        JSON.stringify(["matches"])
      );

      const menu = new StringSelectMenuBuilder()
        .setCustomId(`pl_modules:${channel.id}`)
        .setPlaceholder("Select enabled modules")
        .setMinValues(1)
        .setMaxValues(3)
        .addOptions(
          {
            label: "Live Match Centre",
            value: "matches",
            default: true
          },
          {
            label: "League Table",
            value: "table"
          },
          {
            label: "Upcoming Fixtures",
            value: "fixtures"
          }
        );

      await interaction.reply({
        content:
          `Premier League Configuration\n\n` +
          `Updates channel: <#${channel.id}>\n\n` +
          `Select which modules you want enabled.`,
        components: [
          new ActionRowBuilder().addComponents(menu)
        ],
        flags: MessageFlags.Ephemeral
      });

      await updateAllGuilds();
      return;
    }

    // MATCHES
    if (command === "matches") {
      await interaction.deferReply();

      const matches = await getMatches();

      await interaction.editReply(
        getMatchFeed(matches)
      );

      return;
    }

    // TABLE
    if (command === "table") {
      await interaction.deferReply();

      const data = await getStandings();

      await interaction.editReply(
        getTableMessage(extractStandings(data))
      );

      return;
    }

    // TEAM
    if (command === "team") {
      await interaction.deferReply();

      const name = interaction.options.getString("name");

      const teams = await getTeams();

      const match = teams
        .map(item => item.team)
        .find(team =>
          team.displayName.toLowerCase() === name.toLowerCase()
        );

      if (!match) {
        await interaction.editReply({
          content: "Team not found."
        });
        return;
      }

      const data = await getTeamRoster(match.id);
      const athletes = data.athletes || [];

      const lines = athletes.slice(0, 30).map(item => {
        const player = item.athlete || item;
        return `- ${clean(player.displayName)}`;
      });

      await interaction.editReply(
        componentMessage(
          match.displayName,
          "First-team squad information.",
          lines.length
            ? lines
            : ["No squad information available."]
        )
      );

      return;
    }

    // PLAYER
    if (command === "player") {
      await interaction.deferReply();

      const name = interaction.options.getString("name");

      const teams = await getTeams();

      let found = null;
      let club = null;

      for (const item of teams) {
        const team = item.team;

        try {
          const roster = await getTeamRoster(team.id);

          found = (roster.athletes || [])
            .map(player => player.athlete || player)
            .find(player =>
              player.displayName?.toLowerCase() === name.toLowerCase()
            );

          if (found) {
            club = team.displayName;
            break;
          }
        } catch (error) {
          console.error("Roster lookup failed:", error.message);
        }
      }

      if (!found) {
        await interaction.editReply({
          content: "Player not found in the available team rosters."
        });
        return;
      }

      await interaction.editReply(
        componentMessage(
          found.displayName,
          `Club: ${club}\nPosition: ${found.position?.displayName || "Not available"}`,
          [
            `Nationality: ${found.citizenship || "Not available"}`,
            `Jersey: ${found.jersey || "Not available"}`
          ]
        )
      );

      return;
    }

    // AI ASK
    if (command === "ask") {
      await interaction.deferReply();

      const question = interaction.options.getString("question");

      const answer = await askGroq(question);

      await interaction.editReply(
        componentMessage(
          "Premier League Football Assistant",
          answer.slice(0, 4000)
        )
      );
    }

  } catch (error) {
    console.error("Interaction error:", error);

    const response = {
      content: "Something went wrong. Please try again.",
      flags: MessageFlags.Ephemeral
    };

    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(response).catch(() => {});
    } else {
      await interaction.reply(response).catch(() => {});
    }
  }
});

// ==========================================
// BOT STARTUP
// ==========================================

client.once("ready", async () => {
  console.log("--------------------------------");
  console.log(`${client.user.tag} is online.`);
  console.log(`Serving ${client.guilds.cache.size} servers.`);
  console.log("Premier League bot is running.");
  console.log("--------------------------------");

  try {
    await registerCommands();
    await updateAllGuilds();
  } catch (error) {
    console.error("Startup error:", error);
  }

  setInterval(() => {
    updateAllGuilds().catch(error => {
      console.error("Automatic update error:", error);
    });
  }, CFG.pollInterval);
});

client.on("guildCreate", guild => {
  console.log(`Added to server: ${guild.name}`);
});

client.on("guildDelete", guild => {
  console.log(`Removed from server: ${guild.name}`);
});

process.on("unhandledRejection", error => {
  console.error("Unhandled rejection:", error);
});

client.login(process.env.DISCORD_TOKEN);
