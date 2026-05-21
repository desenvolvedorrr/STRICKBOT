require('dotenv').config();
const { 
    Client, GatewayIntentBits, Partials, Collection, 
    REST, Routes, SlashCommandBuilder, EmbedBuilder, 
    PermissionFlagsBits, ChannelType 
} = require('discord.js');
const { joinVoiceChannel, getVoiceConnection } = require('@discordjs/voice');
const Database = require('better-sqlite3');

// Inicializando o Banco de Dados SQLite
const db = new Database('moderation.sqlite');
db.exec(`
    CREATE TABLE IF NOT EXISTS guild_configs (
        guild_id TEXT PRIMARY KEY,
        protected_channel TEXT,
        log_channel TEXT
    );
    CREATE TABLE IF NOT EXISTS user_punishments (
        user_id TEXT,
        guild_id TEXT,
        count INTEGER DEFAULT 0,
        PRIMARY KEY (user_id, guild_id)
    );
`);

// Configuração do Cliente
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildVoiceStates
    ],
    partials: [Partials.Message, Partials.Channel, Partials.GuildMember]
});

const TIMEOUT_DURATION = 7 * 24 * 60 * 60 * 1000; // 7 Dias em milissegundos

// Definição dos Slash Commands
const commands = [
    new SlashCommandBuilder()
        .setName('configurar-zona')
        .setDescription('Configura o sistema de Zona Protegida.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addChannelOption(option => 
            option.setName('canal_protegido')
                .setDescription('O canal onde qualquer mensagem resulta em punição.')
                .setRequired(true)
                .addChannelTypes(ChannelType.GuildText))
        .addChannelOption(option => 
            option.setName('canal_logs')
                .setDescription('O canal onde os logs de punição serão enviados.')
                .setRequired(true)
                .addChannelTypes(ChannelType.GuildText)),
                
    new SlashCommandBuilder()
        .setName('mensagem-antigolpe')
        .setDescription('Envia o aviso do sistema automático no canal atual.')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    new SlashCommandBuilder()
        .setName('call')
        .setDescription('Faz o bot entrar no seu canal de voz.'),

    new SlashCommandBuilder()
        .setName('sair')
        .setDescription('Faz o bot sair do canal de voz atual.')
].map(command => command.toJSON());

// Evento: Bot Pronto
client.once('ready', async () => {
    console.log(`[ONLINE] Bot logado como ${client.user.tag}`);
    
    // Registro de comandos
    const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);
    try {
        console.log('[SISTEMA] Atualizando Slash Commands...');
        await rest.put(
            Routes.applicationCommands(process.env.CLIENT_ID),
            { body: commands }
        );
        console.log('[SISTEMA] Slash Commands registrados com sucesso!');
    } catch (error) {
        console.error('[ERRO] Falha ao registrar comandos:', error);
    }
});

// Evento: Interações (Slash Commands)
client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;
    const { commandName, guildId } = interaction;

    try {
        if (commandName === 'configurar-zona') {
            const protectedChannel = interaction.options.getChannel('canal_protegido');
            const logChannel = interaction.options.getChannel('canal_logs');

            const stmt = db.prepare(`
                INSERT INTO guild_configs (guild_id, protected_channel, log_channel) 
                VALUES (?, ?, ?) 
                ON CONFLICT(guild_id) DO UPDATE SET 
                protected_channel = excluded.protected_channel, 
                log_channel = excluded.log_channel
            `);
            stmt.run(guildId, protectedChannel.id, logChannel.id);

            await interaction.reply({ content: `✅ **Sucesso!** \nCanal Protegido: ${protectedChannel}\nCanal de Logs: ${logChannel}`, ephemeral: true });
        }

        if (commandName === 'mensagem-antigolpe') {
            const embed = new EmbedBuilder()
                .setTitle('⚠️ SISTEMA DE SEGURANÇA ATIVADO')
                .setDescription('Este canal é estritamente monitorado por um sistema de inteligência e moderação automática.\n\n**Qualquer tentativa de envio de:**\n> • Mensagens de texto\n> • Anexos ou arquivos\n> • Stickers\n\nResultará em **exclusão imediata** e **7 dias de isolamento (Timeout)** automático e irrevogável.')
                .setColor('#580A1A') // Vermelho/Roxo escuro premium
                .setFooter({ text: 'Sistema Anti-Golpe & Moderação', iconURL: client.user.displayAvatarURL() })
                .setTimestamp();

            await interaction.channel.send({ embeds: [embed] });
            await interaction.reply({ content: '✅ Mensagem enviada com sucesso.', ephemeral: true });
        }

        if (commandName === 'call') {
            const voiceChannel = interaction.member.voice.channel;
            if (!voiceChannel) {
                return interaction.reply({ content: '❌ Você precisa estar em um canal de voz para usar este comando.', ephemeral: true });
            }

            joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId: interaction.guildId,
                adapterCreator: interaction.guild.voiceAdapterCreator,
            });

            await interaction.reply({ content: `🎙️ Entrei no canal de voz: **${voiceChannel.name}**`, ephemeral: true });
        }

        if (commandName === 'sair') {
            const connection = getVoiceConnection(interaction.guildId);
            if (!connection) {
                return interaction.reply({ content: '❌ Eu não estou em nenhum canal de voz neste servidor.', ephemeral: true });
            }
            connection.destroy();
            await interaction.reply({ content: '👋 Saí do canal de voz.', ephemeral: true });
        }
    } catch (error) {
        console.error('[ERRO INTERACTION]', error);
        if (!interaction.replied) {
            await interaction.reply({ content: '❌ Ocorreu um erro interno ao processar o comando.', ephemeral: true });
        }
    }
});

// Evento: Moderação da Zona Protegida
client.on('messageCreate', async message => {
    // Ignorar bots e DMs
    if (message.author.bot || !message.guild) return;

    // Buscar configs do servidor
    const config = db.prepare('SELECT * FROM guild_configs WHERE guild_id = ?').get(message.guild.id);
    if (!config || message.channel.id !== config.protected_channel) return;

    // Ignorar administradores
    if (message.member.permissions.has(PermissionFlagsBits.Administrator)) return;

    try {
        // Deletar a mensagem imediatamente (cobre texto, anexos, stickers, vazias)
        await message.delete().catch(() => {});

        // Verificar hierarquia antes do timeout (o bot pode punir o usuário?)
        if (!message.member.manageable) {
            console.log(`[AVISO] Tentativa de punir ${message.author.tag}, mas ele possui um cargo maior que o bot.`);
            return;
        }

        // Aplicar Timeout de 7 dias
        await message.member.timeout(TIMEOUT_DURATION, 'Enviou mensagem na zona protegida automática.');

        // Atualizar contador no banco de dados
        const updateCount = db.prepare(`
            INSERT INTO user_punishments (user_id, guild_id, count) 
            VALUES (?, ?, 1) 
            ON CONFLICT(user_id, guild_id) DO UPDATE SET count = count + 1
        `);
        updateCount.run(message.author.id, message.guild.id);

        const userRecord = db.prepare('SELECT count FROM user_punishments WHERE user_id = ? AND guild_id = ?').get(message.author.id, message.guild.id);

        // Enviar Log
        if (config.log_channel) {
            const logChannel = message.guild.channels.cache.get(config.log_channel);
            if (logChannel) {
                const logEmbed = new EmbedBuilder()
                    .setTitle('🔨 Punição Automática: Zona Protegida')
                    .setColor('#580A1A')
                    .addFields(
                        { name: 'Usuário', value: `${message.author} (\`${message.author.id}\`)`, inline: true },
                        { name: 'Canal', value: `${message.channel}`, inline: true },
                        { name: 'Punições Acumuladas', value: `${userRecord.count} vezes`, inline: true },
                        { name: 'Motivo', value: 'Violação da Zona Protegida (7 dias de Timeout)' }
                    )
                    .setThumbnail(message.author.displayAvatarURL({ dynamic: true }))
                    .setTimestamp();

                await logChannel.send({ embeds: [logEmbed] });
            }
        }
    } catch (error) {
        console.error('[ERRO MESSAGE_CREATE]', error);
    }
});

// Tratamento de erros globais para evitar que o bot caia
process.on('unhandledRejection', error => {
    console.error('Unhandled promise rejection:', error);
});

// Iniciar o bot
client.login(process.env.TOKEN);