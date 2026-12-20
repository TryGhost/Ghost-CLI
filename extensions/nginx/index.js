const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('os');
const dns = require('dns');
const url = require('url');
const {isIP} = require('net');
const path = require('path');
const template = require('lodash/template');
const sysinfo = require('systeminformation');

const {Extension, errors} = require('../../lib');
const {CliError} = errors;

const {errorWrapper, parseResolvers} = require('./utils');

const nginxConfigPath = process.env.NGINX_CONFIG_PATH || '/etc/nginx';
const nginxProgramName = process.env.NGINX_PROGRAM_NAME || 'nginx';
const resolvConfPath = process.env.NGINX_RESOLV_CONF || '/etc/resolv.conf';

class NginxExtension extends Extension {
    migrations() {
        const migrations = require('./migrations');

        return [
            {
                before: '1.2.0',
                title: 'Migrating SSL certs',
                skip: () => !this.system.platform.linux || !fs.existsSync(path.join(os.homedir(), '.acme.sh')),
                task: migrations.migrateSSL.bind(this)
            },
            {
                before: '1.31.0',
                title: 'Fixing ActivityPub DNS resolution in nginx config',
                skip: () => !this.system.platform.linux,
                task: migrations.migrateActivityPubDns.bind(this)
            },
            {
                before: '1.31.0',
                title: 'Updating X-Forwarded-For header in nginx config',
                skip: () => !this.system.platform.linux,
                task: migrations.migrateXForwardedFor.bind(this)
            },
            {
                before: '1.35.0',
                title: 'Adding the Bluesky handle route to nginx config',
                skip: () => !this.system.platform.linux,
                task: migrations.migrateAtprotoDidRoute.bind(this)
            },
            {
                before: '1.36.0',
                title: 'Updating ActivityPub Host header in nginx config',
                skip: () => !this.system.platform.linux,
                task: migrations.migrateActivityPubForwardedHost.bind(this)
            }
        ];
    }

    /**
     * Nginx OSS doesn't read /etc/resolv.conf, so the system nameservers have to be
     * templated into any config that resolves a hostname at request time.
     *
     * @returns {string} Space separated list of resolver addresses
     * @method getResolvers
     * @public
     */
    getResolvers() {
        try {
            return parseResolvers(fs.readFileSync(resolvConfPath, 'utf8'));
        } catch {
            return parseResolvers('');
        }
    }

    setup() {
        // ghost setup --local, skip
        const enabled = ({argv}) => !argv.local;

        return [
            {
                id: 'nginx',
                name: 'Nginx',
                task: errorWrapper((...args) => this.setupNginx(...args)),
                enabled,
                skip: async ({instance}) => {
                    const isSupported = await this.isSupported();
                    if (!isSupported) {
                        return 'Nginx is not installed. Skipping Nginx setup.';
                    }

                    const {port, hostname} = url.parse(instance.config.get('url'));

                    if (port) {
                        return 'Your url contains a port. Skipping Nginx setup.';
                    }

                    const confFile = `${hostname}.conf`;

                    if (fs.existsSync(`${nginxConfigPath}/sites-available/${confFile}`)) {
                        return 'Nginx configuration already found for this url. Skipping Nginx setup.';
                    }

                    return false;
                }
            },
            {
                id: 'ssl',
                name: 'SSL',
                enabled,
                task: (...args) => this.setupSSL(...args),
                skip: ({tasks, instance, argv, single}) => {
                    if (tasks.nginx.isSkipped()) {
                        return 'Nginx setup task was skipped, skipping SSL setup';
                    }

                    if (tasks.nginx.hasFailed()) {
                        return 'Nginx setup task failed, skipping SSL setup';
                    }

                    const {hostname} = url.parse(instance.config.get('url'));
                    const confFile = `${hostname}-ssl.conf`;

                    if (isIP(hostname)) {
                        return 'SSL certs cannot be generated for IP addresses, skipping';
                    }

                    if (fs.existsSync(`${nginxConfigPath}/sites-available/${confFile}`)) {
                        return 'SSL has already been set up, skipping';
                    }

                    if (!argv.prompt && !argv.sslemail) {
                        return 'SSL email must be provided via the --sslemail option, skipping SSL setup';
                    }

                    if (!fs.existsSync(`${nginxConfigPath}/sites-available/${hostname}.conf`)) {
                        return single ? 'Nginx config file does not exist, skipping SSL setup' : true;
                    }

                    return false;
                }
            }
        ];
    }

    async setupNginx({instance}) {
        const {hostname, pathname} = url.parse(instance.config.get('url'));
        const conf = template(fs.readFileSync(path.join(__dirname, 'templates', 'nginx.conf'), 'utf8'));

        const rootPath = path.resolve(instance.dir, 'system', 'nginx-root');
        const confFile = `${hostname}.conf`;

        const generatedConfig = conf({
            url: hostname,
            webroot: rootPath,
            location: pathname !== '/' ? `^~ ${pathname}` : '/',
            port: instance.config.get('server.port'),
            resolvers: this.getResolvers()
        });

        await this.template(generatedConfig, 'nginx config', confFile, `${nginxConfigPath}/sites-available`);
        await this.ui.sudo([
            'ln',
            '-sf',
            `${nginxConfigPath}/sites-available/${confFile}`,
            `${nginxConfigPath}/sites-enabled/${confFile}`
        ]);
        await this.restartNginx();
    }

    setupSSL({instance, argv}) {
        const parsedUrl = url.parse(instance.config.get('url'));
        const confFile = `${parsedUrl.hostname}-ssl.conf`;

        const acme = require('./acme');

        const rootPath = path.resolve(instance.dir, 'system', 'nginx-root');
        const dhparamFile = `${nginxConfigPath}/snippets/dhparam.pem`;
        const sslParamsFile = `${nginxConfigPath}/snippets/ssl-params.conf`;
        const sslParamsConf = template(fs.readFileSync(path.join(__dirname, 'templates', 'ssl-params.conf'), 'utf8'));

        return this.ui.listr(
            [
                {
                    title: 'Checking DNS resolution',
                    task: () =>
                        new Promise((resolve, reject) => {
                            dns.lookup(parsedUrl.hostname, {family: 4}, error => (error ? reject(error) : resolve()));
                        }).catch(error => {
                            if (error.code !== 'ENOTFOUND') {
                                // Some other error
                                throw new CliError({
                                    message: `Error trying to lookup DNS for '${parsedUrl.hostname}'`,
                                    err: error
                                });
                            }

                            // DNS entry has not populated yet, log an error and skip rest of the
                            // ssl configuration
                            const text = [
                                "Uh-oh! It looks like your domain isn't set up correctly yet.",
                                "Because of this, SSL setup won't work correctly. Once you've set up your domain",
                                "and pointed it at this server's IP, try running `ghost setup ssl` again."
                            ];
                            throw new CliError({
                                message: text.join('\n'),
                                task: 'Setting up SSL'
                            });
                        })
                },
                {
                    title: 'Getting additional configuration',
                    task: async () => {
                        if (argv.sslemail) {
                            return;
                        }

                        const {email} = await this.ui.prompt({
                            name: 'email',
                            type: 'input',
                            message: 'Enter your email (For SSL Certificate)',
                            validate: value => Boolean(value) || 'You must supply an email'
                        });
                        argv.sslemail = email;
                    }
                },
                {
                    title: 'Installing acme.sh',
                    task: () => acme.install(this.ui)
                },
                {
                    title: 'Creating web root directory',
                    task: () => fsp.mkdir(rootPath, {recursive: true})
                },
                {
                    title: "Getting SSL Certificate from Let's Encrypt",
                    task: () => acme.generate(this.ui, parsedUrl.hostname, rootPath, argv.sslemail, argv.sslstaging)
                },
                {
                    title: 'Generating Encryption Key (may take a few minutes)',
                    skip: () => fs.existsSync(dhparamFile),
                    task: errorWrapper(() =>
                        this.ui.sudo(['openssl', 'dhparam', '-dsaparam', '-out', dhparamFile, '2048'])
                    )
                },
                {
                    title: 'Generating SSL security headers',
                    skip: () => fs.existsSync(sslParamsFile),
                    task: errorWrapper(async () => {
                        const tmpfile = path.join(os.tmpdir(), 'ssl-params.conf');
                        await fsp.writeFile(tmpfile, sslParamsConf({dhparam: dhparamFile}), {encoding: 'utf8'});
                        await this.ui.sudo(['mv', tmpfile, sslParamsFile]);
                    })
                },
                {
                    title: 'Generating SSL configuration',
                    task: errorWrapper(async () => {
                        const acmeFolder = path.join('/etc/letsencrypt', parsedUrl.hostname);
                        const sslConf = template(
                            fs.readFileSync(path.join(__dirname, 'templates', 'nginx-ssl.conf'), 'utf8')
                        );
                        const generatedSslConfig = sslConf({
                            url: parsedUrl.hostname,
                            webroot: rootPath,
                            fullchain: path.join(acmeFolder, 'fullchain.cer'),
                            privkey: path.join(acmeFolder, `${parsedUrl.hostname}.key`),
                            sslparams: sslParamsFile,
                            location: parsedUrl.pathname !== '/' ? `^~ ${parsedUrl.pathname}` : '/',
                            port: instance.config.get('server.port'),
                            resolvers: this.getResolvers()
                        });

                        await this.template(
                            generatedSslConfig,
                            'ssl config',
                            confFile,
                            `${nginxConfigPath}/sites-available`
                        );
                        await this.ui.sudo([
                            'ln',
                            '-sf',
                            `${nginxConfigPath}/sites-available/${confFile}`,
                            `${nginxConfigPath}/sites-enabled/${confFile}`
                        ]);
                    })
                },
                {
                    title: 'Restarting Nginx',
                    task: () => this.restartNginx()
                }
            ],
            false
        );
    }

    async uninstall({config}) {
        const instanceUrl = config.get('url');

        if (!instanceUrl) {
            return;
        }

        const parsedUrl = url.parse(instanceUrl);
        const confFile = `${parsedUrl.hostname}.conf`;
        const sslConfFile = `${parsedUrl.hostname}-ssl.conf`;

        let restart = false;

        if (fs.existsSync(`${nginxConfigPath}/sites-available/${confFile}`)) {
            restart = true;

            // Nginx config exists, remove it
            try {
                await this.ui.sudo(['rm', '-f', `${nginxConfigPath}/sites-available/${confFile}`]);
                await this.ui.sudo(['rm', '-f', `${nginxConfigPath}/sites-enabled/${confFile}`]);
            } catch (error) {
                throw new CliError({
                    message: `Nginx config file link could not be removed, you will need to do this manually for ${nginxConfigPath}/sites-available/${confFile}.`,
                    help: `Try running 'rm -f ${nginxConfigPath}/sites-available/${confFile} && rm -f ${nginxConfigPath}/sites-enabled/${confFile}'`,
                    err: error
                });
            }
        }

        if (fs.existsSync(`${nginxConfigPath}/sites-available/${sslConfFile}`)) {
            restart = true;

            // SSL config exists, remove it
            try {
                await this.ui.sudo(['rm', '-f', `${nginxConfigPath}/sites-available/${sslConfFile}`]);
                await this.ui.sudo(['rm', '-f', `${nginxConfigPath}/sites-enabled/${sslConfFile}`]);
            } catch (error) {
                throw new CliError({
                    message: `SSL config file link could not be removed, you will need to do this manually for ${nginxConfigPath}/sites-available/${sslConfFile}.`,
                    help: `Try running 'rm -f ${nginxConfigPath}/sites-available/${sslConfFile} && rm -f ${nginxConfigPath}/sites-enabled/${sslConfFile}'`,
                    err: error
                });
            }
        }

        if (restart) {
            await this.restartNginx();
        }
    }

    async restartNginx() {
        try {
            await this.ui.sudo([nginxProgramName, '-s', 'reload']);
        } catch (error) {
            throw new CliError({
                message: 'Failed to restart Nginx.',
                err: error
            });
        }
    }

    async isSupported() {
        try {
            const services = await sysinfo.services('*');
            return services.some(s => s.name === nginxProgramName);
        } catch {
            return false;
        }
    }
}

module.exports = NginxExtension;
