const {
  Client,
  GatewayIntentBits,
  Events,
} = require('discord.js');
const {
  joinVoiceChannel,
  EndBehaviorType,
  getVoiceConnection,
} = require('@discordjs/voice');
const prism = require('prism-media');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const OpenAI = require('openai');
const { toFile } = require('openai/uploads');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const TARGET_LANG = process.env.TARGET_LANG || 'Arabic';
const PREFIX = '!';

function opusStreamToWavBuffer(opusStream) {
  return new Promise((resolve, reject) => {
    const opusDecoder = new prism.opus.Decoder({
      rate: 48000,
      channels: 2,
      frameSize: 960,
    });

    const ffmpeg = spawn(ffmpegPath, [
      '-f', 's16le',
      '-ar', '48000',
      '-ac', '2',
      '-i', 'pipe:0',
      '-f', 'wav',
      '-ar', '16000',
      '-ac', '1',
      'pipe:1',
    ]);

    const wavChunks = [];
    let settled = false;

    const finishError = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    ffmpeg.stdout.on('data', (chunk) => wavChunks.push(chunk));
    ffmpeg.stderr.on('data', () => {});
    ffmpeg.on('error', finishError);
    opusDecoder.on('error', finishError);
    opusStream.on('error', finishError);

    ffmpeg.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve(Buffer.concat(wavChunks));
      } else {
        reject(new Error(`ffmpeg exited with code ${code}`));
      }
    });

    opusStream.pipe(opusDecoder).pipe(ffmpeg.stdin);
  });
}

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  if (!message.content.startsWith(PREFIX)) return;

  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = args.shift()?.toLowerCase();

  if (command === 'join') {
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) {
      return message.reply('ادخل إلى روم صوتي أولاً ثم اكتب `!join`.');
    }

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: message.guild.id,
      adapterCreator: message.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
    });

    await message.reply(
      `انضممت إلى **${voiceChannel.name}** وسأترجم الكلام إلى **${TARGET_LANG}**.`
    );

    const receiver = connection.receiver;

    receiver.speaking.on('start', async (userId) => {
      const speaker = await message.guild.members.fetch(userId).catch(() => null);
      if (!speaker || speaker.user.bot) return;

      const opusStream = receiver.subscribe(userId, {
        end: {
          behavior: EndBehaviorType.AfterSilence,
          duration: 1000,
        },
      });

      try {
        const wavBuffer = await opusStreamToWavBuffer(opusStream);
        if (wavBuffer.length < 2000) return;

        const audioFile = await toFile(wavBuffer, 'speech.wav', {
          type: 'audio/wav',
        });

        const transcription = await openai.audio.transcriptions.create({
          file: audioFile,
          model: 'whisper-1',
        });

        const originalText = transcription.text?.trim();
        if (!originalText) return;

        const completion = await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          temperature: 0.2,
          messages: [
            {
              role: 'system',
              content: `Translate the user's spoken transcript into ${TARGET_LANG}. Return ONLY the natural translation without extra commentary.`,
            },
            {
              role: 'user',
              content: originalText,
            },
          ],
        });

        const translatedText = completion.choices[0]?.message?.content?.trim();
        if (!translatedText) return;

        await message.channel.send(
          `**${speaker.displayName}:** ${originalText}\n**الترجمة (${TARGET_LANG}):** ${translatedText}`
        );
      } catch (err) {
        console.error('Voice translation error:', err);
      }
    });
  } else if (command === 'leave') {
    const connection = getVoiceConnection(message.guild.id);
    if (!connection) {
      return message.reply('لست متصلاً بأي روم صوتي حالياً.');
    }
    connection.destroy();
    await message.reply('خرجت من الروم الصوتي.');
  }
});

client.login(process.env.DISCORD_BOT_TOKEN);
