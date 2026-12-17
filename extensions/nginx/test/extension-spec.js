'use strict';

const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const modulePath = '../index';
const {errors, Extension} = require('../../../lib');
const configStub = require('../../../test/utils/config-stub');

// Proxied things
const fs = require('node:fs');
const migrations = require('../migrations');

const Nginx = require(modulePath);
const testURL = 'http://ghost.dev';
// const nginxBase = '/etc/nginx/sites-';
const dir = '/var/www/ghost';

function addStubs(instance) {
    instance.isSupported = () => true;
    instance.ui = {
        log: sinon.stub(),
        listr: sinon.stub(),
        prompt: sinon.stub().resolves(),
        sudo: sinon.stub().resolves()
    };
    instance.restartNginx = sinon.stub().resolves();
    return instance;
}

function proxyNginx(proxyOptions) {
    const Nginx = proxyquire(modulePath, proxyOptions);
    const created = new Nginx();
    return addStubs(created);
}

function _get(key) {
    const keys = {
        url: testURL,
        'server.port': 2368
    };

    return keys[key];
}

describe('Unit: Extensions > Nginx', function () {
    afterEach(() => {
        sinon.restore();
    });

    it('inherits from extension', function () {
        expect(Nginx.prototype instanceof Extension).to.be.true;
    });

    it('migrations hook', function () {
        const inst = new Nginx({}, {}, {}, '/some/dir');
        const migrateStub = sinon.stub(migrations, 'migrateSSL');
        const result = inst.migrations();

        expect(result).to.have.length(5);
        const [task] = result;

        expect(task.before).to.equal('1.2.0');
        expect(task.title).to.equal('Migrating SSL certs');

        task.task();
        expect(migrateStub.calledOnce).to.be.true;

        inst.system.platform = {linux: false};
        const exists = sinon.stub(fs, 'existsSync').returns(false);
        expect(task.skip()).to.be.true;
        expect(exists.called).to.be.false;

        inst.system.platform = {linux: true};
        expect(task.skip()).to.be.true;
        expect(exists.calledOnce).to.be.true;

        inst.system.platform = {linux: true};
        exists.returns(true);
        expect(task.skip()).to.be.false;
        expect(exists.calledTwice).to.be.true;
    });

    it('migrations hook (activitypub dns)', function () {
        const inst = new Nginx({}, {}, {}, '/some/dir');
        const migrateStub = sinon.stub(migrations, 'migrateActivityPubDns');
        const [, task] = inst.migrations();

        expect(task.before).to.equal('1.31.0');
        expect(task.title).to.equal('Fixing ActivityPub DNS resolution in nginx config');

        task.task();
        expect(migrateStub.calledOnce).to.be.true;

        inst.system.platform = {linux: false};
        expect(task.skip()).to.be.true;

        inst.system.platform = {linux: true};
        expect(task.skip()).to.be.false;
    });

    it('migrations hook (x-forwarded-for)', function () {
        const inst = new Nginx({}, {}, {}, '/some/dir');
        const migrateStub = sinon.stub(migrations, 'migrateXForwardedFor');
        const [, , task] = inst.migrations();

        expect(task.before).to.equal('1.31.0');
        expect(task.title).to.equal('Updating X-Forwarded-For header in nginx config');

        task.task();
        expect(migrateStub.calledOnce).to.be.true;

        inst.system.platform = {linux: false};
        expect(task.skip()).to.be.true;

        inst.system.platform = {linux: true};
        expect(task.skip()).to.be.false;
    });

    it('migrations hook (atproto-did route)', function () {
        const inst = new Nginx({}, {}, {}, '/some/dir');
        const migrateStub = sinon.stub(migrations, 'migrateAtprotoDidRoute');
        const [, , , task] = inst.migrations();

        expect(task.before).to.equal('1.35.0');
        expect(task.title).to.equal('Adding the Bluesky handle route to nginx config');

        task.task();
        expect(migrateStub.calledOnce).to.be.true;

        inst.system.platform = {linux: false};
        expect(task.skip()).to.be.true;

        inst.system.platform = {linux: true};
        expect(task.skip()).to.be.false;
    });

    it('migrations hook (ActivityPub forwarded host)', function () {
        const inst = new Nginx({}, {}, {}, '/some/dir');
        const migrateStub = sinon.stub(migrations, 'migrateActivityPubForwardedHost');
        const [, , , , task] = inst.migrations();

        expect(task.before).to.equal('1.36.0');
        expect(task.title).to.equal('Updating ActivityPub Host header in nginx config');

        task.task();
        expect(migrateStub.calledOnce).to.be.true;

        inst.system.platform = {linux: false};
        expect(task.skip()).to.be.true;

        inst.system.platform = {linux: true};
        expect(task.skip()).to.be.false;
    });

    describe('getResolvers', function () {
        it('uses the nameservers from resolv.conf', function () {
            const readFileSync = sinon.stub().returns('# comment\nnameserver 127.0.0.53\nnameserver 10.0.0.1\n');
            const ext = proxyNginx({'node:fs': {readFileSync}});

            expect(ext.getResolvers()).to.equal('127.0.0.53 10.0.0.1');
            expect(readFileSync.calledOnceWithExactly('/etc/resolv.conf', 'utf8')).to.be.true;
        });

        it('falls back to public resolvers if resolv.conf is unreadable', function () {
            const readFileSync = sinon.stub().throws(new Error('ENOENT'));
            const ext = proxyNginx({'node:fs': {readFileSync}});

            expect(ext.getResolvers()).to.equal('1.1.1.1 8.8.8.8');
        });
    });

    describe('setup hook', function () {
        function tasks(i) {
            const inst = new Nginx({}, {}, {}, '/some/dir');
            const result = inst.setup();
            expect(result).to.have.length(2);
            return {inst, task: result[i]};
        }

        it('nginx', async function () {
            const {task, inst} = tasks(0);
            const nginxStub = sinon.stub(inst, 'setupNginx');

            // Check nginx
            expect(task.id).to.equal('nginx');
            expect(task.name).to.equal('Nginx');
            expect(task.enabled({argv: {local: false}})).to.be.true;
            expect(task.enabled({argv: {local: true}})).to.be.false;

            task.task('some', 'args');
            expect(nginxStub.calledOnce).to.be.true;
            expect(nginxStub.calledWithExactly('some', 'args')).to.be.true;

            const supportedStub = sinon.stub(inst, 'isSupported').returns(false);
            const exists = sinon.stub(fs, 'existsSync').returns(true);
            const config = configStub();
            const ctx = {instance: {config}};

            function reset() {
                exists.resetHistory();
                config.get.reset();
            }

            expect(await task.skip(ctx)).to.contain('Nginx is not installed.');
            expect(config.get.called).to.be.false;
            expect(supportedStub.calledOnce).to.be.true;
            expect(exists.called).to.be.false;

            reset();
            supportedStub.returns(true);
            config.get.returns('http://localhost:2368');
            expect(await task.skip(ctx)).to.contain('Your url contains a port.');
            expect(config.get.called).to.be.true;
            expect(exists.called).to.be.false;

            reset();
            config.get.returns('https://ghost.dev');
            expect(await task.skip(ctx)).to.contain('Nginx configuration already found for this url.');
            expect(config.get.called).to.be.true;
            expect(exists.calledOnce).to.be.true;

            reset();
            config.get.returns('https://ghost.dev');
            exists.returns(false);
            expect(await task.skip(ctx)).to.be.false;
            expect(config.get.called).to.be.true;
            expect(exists.calledOnce).to.be.true;
        });

        it('ssl', function () {
            const ip = sinon.stub();
            const {task, inst} = tasks(1);
            const stub = sinon.stub(inst, 'setupSSL');

            // Check SSL
            expect(task.id).to.equal('ssl');
            expect(task.name).to.equal('SSL');
            expect(task.enabled({argv: {local: false}})).to.be.true;
            expect(task.enabled({argv: {local: true}})).to.be.false;

            task.task('some', 'args');
            expect(stub.calledOnce).to.be.true;
            expect(stub.calledWithExactly('some', 'args')).to.be.true;

            const isSkipped = sinon.stub().returns(false);
            const hasFailed = sinon.stub().returns(false);
            const exists = sinon.stub(fs, 'existsSync');
            const config = configStub();

            const nginx = {isSkipped, hasFailed};
            const context = {tasks: {nginx}, instance: {config}};

            isSkipped.returns(true);
            expect(task.skip(context)).to.contain('Nginx setup task was skipped');

            isSkipped.returns(false);
            hasFailed.returns(true);
            expect(task.skip(context)).to.contain('Nginx setup task failed');

            hasFailed.returns(false);
            ip.returns(true);
            config.get.returns('http://127.0.0.1');
            expect(task.skip(context)).to.contain('SSL certs cannot be generated for IP addresses');
            expect(exists.called).to.be.false;

            ip.returns(false);
            exists.returns(true);
            config.get.returns('http://ghost.dev');
            expect(task.skip(context)).to.contain('SSL has already been set up');
            expect(exists.calledOnce).to.be.true;

            exists.reset();
            exists.returns(false);
            expect(task.skip(Object.assign({argv: {prompt: false}}, context))).to.contain('SSL email must be provided');
            expect(exists.calledOnce).to.be.true;

            const argv = {prompt: true, sslemail: 'test@ghost.org'};

            exists.resetHistory();
            expect(task.skip(Object.assign({argv, single: true}, context))).to.contain(
                'Nginx config file does not exist'
            );
            expect(exists.calledTwice).to.be.true;

            exists.resetHistory();
            expect(task.skip(Object.assign({argv, single: false}, context))).to.be.true;
            expect(exists.calledTwice).to.be.true;

            exists.reset();
            exists.onFirstCall().returns(false);
            exists.onSecondCall().returns(true);
            expect(task.skip(Object.assign({argv}, context))).to.be.false;
            expect(exists.calledTwice).to.be.true;
        });
    });

    describe('setupNginx', function () {
        const config = configStub();
        config.get.callsFake(_get);

        it('Generates the proper config', async function () {
            const name = 'ghost.dev.conf';
            const expectedLn = ['ln', '-sf', `/etc/nginx/sites-available/${name}`, `/etc/nginx/sites-enabled/${name}`];
            const expectedConfig = {
                url: 'ghost.dev',
                webroot: `${dir}/system/nginx-root`,
                location: '/',
                port: 2368,
                resolvers: '1.1.1.1 8.8.8.8'
            };
            const loadStub = sinon.stub().returns('nginx config file');
            const templateStub = sinon.stub().returns(loadStub);
            const ext = proxyNginx({
                'node:fs': {
                    existsSync: () => false,
                    readFileSync: () => 'hello'
                },
                'lodash/template': templateStub
            });
            ext.template = sinon.stub().resolves();
            const sudo = sinon.stub().resolves();
            ext.ui.sudo = sudo;

            await ext.setupNginx({instance: {config, dir}});
            expect(templateStub.calledOnce).to.be.true;
            expect(loadStub.calledOnce).to.be.true;
            expect(loadStub.args[0][0]).to.deep.equal(expectedConfig);
            expect(sudo.calledOnce).to.be.true;
            expect(sudo.args[0][0]).to.deep.equal(expectedLn);
            expect(ext.restartNginx.calledOnce).to.be.true;

            // Testing handling of subdirectory installations

            loadStub.reset();
            config.get.withArgs('url').returns(`${testURL}/a/b/c`);
            expectedConfig.location = '^~ /a/b/c';

            await ext.setupNginx({instance: {config, dir}});
            expect(loadStub.calledOnce).to.be.true;
            expect(loadStub.args[0][0]).to.deep.equal(expectedConfig);
        });

        it("passes the error if it's already a CliError", async function () {
            const name = 'ghost.dev.conf';
            const expectedLn = ['ln', '-sf', `/etc/nginx/sites-available/${name}`, `/etc/nginx/sites-enabled/${name}`];
            const loadStub = sinon.stub().returns('nginx config file');
            const templateStub = sinon.stub().returns(loadStub);
            const ext = proxyNginx({
                'node:fs': {
                    existsSync: () => false,
                    readFileSync: () => 'hello'
                },
                'lodash/template': templateStub
            });
            const sudo = sinon.stub().resolves();
            ext.template = sinon.stub().resolves();
            ext.ui.sudo = sudo;
            ext.restartNginx = sinon.stub().rejects(new errors.CliError('Did not restart'));

            try {
                await ext.setupNginx({instance: {config, dir}});
            } catch (error) {
                expect(error).to.exist;
                expect(error).to.be.an.instanceof(errors.CliError);
                expect(error.message).to.be.equal('Did not restart');
                expect(templateStub.calledOnce).to.be.true;
                expect(loadStub.calledOnce).to.be.true;
                expect(sudo.calledOnce).to.be.true;
                expect(sudo.args[0][0]).to.deep.equal(expectedLn);
                expect(ext.restartNginx.calledOnce).to.be.true;
                return;
            }

            expect(false, 'Promise should have rejected').to.be.true;
        });
    });

    describe('setupSSL', function () {
        let stubs;
        let ctx;
        let proxy;
        const fsExp = new RegExp(/-ssl/);

        function getTasks(ext, argv = {}) {
            ext.setupSSL(Object.assign({argv}, ctx));

            expect(ext.ui.log.called, 'getTasks: ui.log').to.be.false;
            expect(ext.ui.listr.calledOnce, 'getTasks: ui.listr').to.be.true;
            return ext.ui.listr.args[0][0];
        }

        beforeEach(function () {
            stubs = {
                es: sinon.stub().callsFake(value => !fsExp.test(value))
            };
            ctx = {
                instance: {
                    config: {get: _get},
                    dir: dir
                },
                single: true
            };
            proxy = {
                'node:fs': {
                    existsSync: stubs.es,
                    readFileSync: value => value
                },
                'node:fs/promises': {}
            };
        });

        describe('DNS', function () {
            let DNS;

            beforeEach(function () {
                DNS = new Error('DNS_ERROR');
                proxy.dns = {
                    lookup: () => {
                        throw DNS;
                    }
                };
            });

            it('Breaks if DNS fails (Not found & unknown)', function () {
                DNS.code = 'ENOTFOUND';
                let ctx = {};
                const ext = proxyNginx(proxy);
                const tasks = getTasks(ext);
                const log = ext.ui.log;
                let firstSet = false;

                return tasks[0]
                    .task()
                    .then(() => {
                        expect(true, 'task should have errored').to.be.false;
                    })
                    .catch(error => {
                        expect(error).to.be.an.instanceof(errors.CliError);
                        expect(error.message).to.contain("your domain isn't set up correctly");

                        DNS.code = 'PEACHESARETASTY';
                        firstSet = true;
                        return tasks[0].task(ctx);
                    })
                    .then(() => {
                        expect(false, 'Promise should have rejected').to.be.true;
                    })
                    .catch(err => {
                        expect(firstSet, `ENOTFOUND Failed: ${err}`).to.be.true;
                        expect(err).to.exist;
                        expect(err.options.message).to.match(/Error trying to lookup DNS for 'ghost.dev'/);
                        expect(err.options.err.code).to.equal(DNS.code);
                        expect(log.called).to.be.false;
                        expect(ctx.dnsfail).to.not.exist;
                    });
            });
        });

        describe('Email', function () {
            it('Loads additional config', function () {
                const ext = proxyNginx(proxy);
                let tasks = getTasks(ext, {sslemail: 'ghost.is@pretty.great'});
                const args = {};

                return tasks[1]
                    .task()
                    .then(() => {
                        expect(ext.ui.prompt.called, '4').to.be.false;

                        ext.ui.prompt.callsFake(opts => {
                            const email = 'ghost.is@pretty.great';
                            const fail = opts.validate('');
                            const pass = opts.validate(email);
                            expect(fail).to.match(/supply an email/);
                            expect(pass).to.be.true;
                            return Promise.resolve({email});
                        });
                        ext.ui.listr.reset();
                        tasks = getTasks(ext, args);
                        return tasks[1].task();
                    })
                    .then(() => {
                        expect(ext.ui.prompt.called).to.be.true;
                        expect(args.sslemail).to.equal('ghost.is@pretty.great');
                    });
            });
        });

        describe('acme', function () {
            it('runs acme install task', function () {
                const installStub = sinon.stub().resolves();
                const ext = proxyNginx(
                    Object.assign(proxy, {
                        './acme': {install: installStub}
                    })
                );
                const tasks = getTasks(ext, {});

                return tasks[2].task(null).then(() => {
                    expect(installStub.calledOnce).to.be.true;
                    expect(installStub.calledWithExactly(ext.ui)).to.be.true;
                });
            });

            it('creates web root directory', function () {
                const ensureDirStub = sinon.stub().resolves();
                proxy['node:fs/promises'].mkdir = ensureDirStub;
                const ext = proxyNginx(proxy);
                const tasks = getTasks(ext);

                return tasks[3].task().then(() => {
                    expect(ensureDirStub.calledOnce).to.be.true;
                    expect(ensureDirStub.calledWithExactly(`${dir}/system/nginx-root`, {recursive: true})).to.be.true;
                });
            });

            it('runs acme generate task', function () {
                const generateStub = sinon.stub().resolves();
                const ext = proxyNginx(
                    Object.assign(proxy, {
                        './acme': {generate: generateStub}
                    })
                );
                const tasks = getTasks(ext, {sslemail: 'test@example.com', sslstaging: true});

                return tasks[4].task().then(() => {
                    expect(generateStub.calledOnce).to.be.true;
                    expect(
                        generateStub.calledWithExactly(
                            ext.ui,
                            'ghost.dev',
                            '/var/www/ghost/system/nginx-root',
                            'test@example.com',
                            true
                        )
                    ).to.be.true;
                });
            });
        });

        describe('dhparam', function () {
            it('Uses OpenSSL (and skips if already exists)', function () {
                proxy['node:fs'].existsSync = () => true;
                const ext = proxyNginx(proxy);
                const tasks = getTasks(ext);

                expect(tasks[5].skip()).to.be.true;

                return tasks[5].task().then(() => {
                    expect(ext.ui.sudo.calledOnce).to.be.true;
                    expect(ext.ui.sudo.args[0][0]).to.deep.equal([
                        'openssl',
                        'dhparam',
                        '-dsaparam',
                        '-out',
                        '/etc/nginx/snippets/dhparam.pem',
                        '2048'
                    ]);
                });
            });

            it('Rejects when command fails', function () {
                proxy['node:fs'].existsSync = () => false;
                const ext = proxyNginx(proxy);
                ext.ui.sudo.rejects(new Error('Go ask George'));
                const tasks = getTasks(ext);

                expect(tasks[5].skip()).to.be.false;
                return tasks[5]
                    .task()
                    .then(() => {
                        expect(false, 'Promise should have rejected').to.be.true;
                    })
                    .catch(err => {
                        expect(ext.ui.sudo.calledOnce).to.be.true;
                        expect(err.message).to.equal('Go ask George');
                    });
            });
        });

        describe('Headers', function () {
            beforeEach(function () {
                stubs.wf = sinon.stub().resolves();
                proxy['node:fs/promises'].writeFile = stubs.wf;
            });

            it('Writes & moves file to proper location', function () {
                proxy['node:fs'].existsSync = () => true;
                const ext = proxyNginx(proxy);
                const tasks = getTasks(ext);
                expect(tasks[6].skip()).to.be.true;
                return tasks[6].task().then(() => {
                    expect(ext.ui.sudo.calledOnce).to.be.true;
                    const [command, source, destination] = ext.ui.sudo.args[0][0];
                    expect(ext.ui.sudo.args[0][0]).to.have.lengthOf(3);
                    expect(command).to.equal('mv');
                    expect(source).to.match(/ssl-params\.conf$/);
                    expect(destination).to.equal('/etc/nginx/snippets/ssl-params.conf');
                });
            });

            it('Throws an error when moving fails', function () {
                proxy['node:fs'].existsSync = () => false;
                const ext = proxyNginx(proxy);
                ext.ui.sudo.rejects(new Error('Potato'));
                const tasks = getTasks(ext);

                expect(tasks[6].skip()).to.be.false;
                return tasks[6]
                    .task()
                    .then(() => {
                        expect(false, 'Promise should have been rejected').to.be.true;
                    })
                    .catch(err => {
                        expect(ext.ui.sudo.calledOnce).to.be.true;
                        expect(err.message).to.equal('Potato');
                    });
            });
        });

        describe('Config', function () {
            const expectedTemplate = {
                url: 'ghost.dev',
                webroot: '/var/www/ghost/system/nginx-root',
                fullchain: '/etc/letsencrypt/ghost.dev/fullchain.cer',
                privkey: '/etc/letsencrypt/ghost.dev/ghost.dev.key',
                sslparams: '/etc/nginx/snippets/ssl-params.conf',
                location: '/',
                port: 2368,
                resolvers: '1.1.1.1 8.8.8.8'
            };
            const expectedSudo = [
                'ln',
                '-sf',
                '/etc/nginx/sites-available/ghost.dev-ssl.conf',
                '/etc/nginx/sites-enabled/ghost.dev-ssl.conf'
            ];

            beforeEach(function () {
                stubs.templatify = sinon.stub().returns('nginx ssl config');
                stubs.template = sinon.stub().returns(stubs.templatify);
                proxy['node:fs/promises'].writeFile = sinon.stub().resolves();
                proxy['lodash/template'] = stubs.template;
            });

            it('Provides necessary template data', function () {
                const ext = proxyNginx(proxy);
                const tasks = getTasks(ext);
                ext.template = sinon.stub().resolves();
                return tasks[7].task(ctx).then(() => {
                    expect(stubs.template.calledTwice).to.be.true;
                    expect(stubs.templatify.calledOnce).to.be.true;
                    expect(stubs.templatify.args[0][0]).to.deep.equal(expectedTemplate);
                    expect(ext.ui.sudo.calledOnce).to.be.true;
                    expect(ext.ui.sudo.args[0][0]).to.deep.equal(expectedSudo);
                });
            });

            it('Templates subdirectories properly', function () {
                ctx.instance.config.get = key => {
                    return key === 'url' ? 'http://ghost.dev/blog' : 2368;
                };
                const ext = proxyNginx(proxy);
                const tasks = getTasks(ext);
                ext.template = sinon.stub().resolves();
                expectedTemplate.location = '^~ /blog';

                return tasks[7].task(ctx).then(() => {
                    expect(stubs.template.calledTwice).to.be.true;
                    expect(stubs.templatify.calledOnce).to.be.true;
                    expect(stubs.templatify.args[0][0]).to.deep.equal(expectedTemplate);
                });
            });

            it('rejects with error if configuration fails', function () {
                const ext = proxyNginx(proxy);
                const tasks = getTasks(ext);
                const sudo = sinon.stub().rejects({stderr: 'oh no!'});
                ext.template = sinon.stub().resolves();
                ext.ui.sudo = sudo;

                return tasks[7]
                    .task(ctx)
                    .then(() => {
                        expect(false, 'Promise should have been rejected').to.be.true;
                    })
                    .catch(err => {
                        expect(stubs.template.calledTwice).to.be.true;
                        expect(stubs.templatify.calledOnce).to.be.true;
                        expect(ext.ui.sudo.calledOnce).to.be.true;
                        expect(err.options.stderr).to.equal('oh no!');
                    });
            });
        });
        describe('Restart', function () {
            it('Restarts Nginx', function () {
                const ext = proxyNginx(proxy);
                const tasks = getTasks(ext);

                return tasks[8].task(ctx).then(() => {
                    expect(ext.restartNginx.calledOnce).to.be.true;
                });
            });
        });
    });

    describe('uninstall hook', function () {
        const instance = {config: {get: () => 'http://ghost.dev'}};
        const testEs = val => new RegExp(/-ssl/).test(val);

        function stub() {
            const ui = {sudo: sinon.stub(), log: sinon.stub()};
            const exists = sinon.stub(fs, 'existsSync');
            const inst = new Nginx(ui, {}, {}, '/some/dir');
            const restartNginx = sinon.stub(inst, 'restartNginx');

            return {inst, exists, restartNginx, ui};
        }

        it('returns if no url exists in config', function () {
            const config = {get: () => undefined};
            const {exists, inst, restartNginx} = stub();

            return inst.uninstall({config}).then(() => {
                expect(exists.called).to.be.false;
                expect(restartNginx.called).to.be.false;
            });
        });

        it('Leaves nginx alone when no config file exists', function () {
            const {exists, inst, restartNginx} = stub();
            exists.returns(false);

            return inst.uninstall(instance).then(() => {
                expect(exists.calledTwice).to.be.true;
                expect(restartNginx.called).to.be.false;
            });
        });

        it('Removes http config', function () {
            const expectedRm = [
                ['rm', '-f', '/etc/nginx/sites-available/ghost.dev.conf'],
                ['rm', '-f', '/etc/nginx/sites-enabled/ghost.dev.conf']
            ];
            const {exists, inst, restartNginx, ui} = stub();
            exists.callsFake(val => !testEs(val));

            return inst.uninstall(instance).then(() => {
                expect(ui.sudo.calledTwice).to.be.true;
                expect(ui.sudo.args[0][0]).to.deep.equal(expectedRm[0]);
                expect(ui.sudo.args[1][0]).to.deep.equal(expectedRm[1]);
                expect(restartNginx.calledOnce).to.be.true;
            });
        });

        it('Removes https config', function () {
            const expectedRm = [
                ['rm', '-f', '/etc/nginx/sites-available/ghost.dev-ssl.conf'],
                ['rm', '-f', '/etc/nginx/sites-enabled/ghost.dev-ssl.conf']
            ];
            const {exists, inst, restartNginx, ui} = stub();
            exists.callsFake(testEs);

            return inst.uninstall(instance).then(() => {
                expect(ui.sudo.calledTwice).to.be.true;
                expect(ui.sudo.args[0][0]).to.deep.equal(expectedRm[0]);
                expect(ui.sudo.args[1][0]).to.deep.equal(expectedRm[1]);
                expect(restartNginx.calledOnce).to.be.true;
            });
        });

        it('Handles symlink removal fails smoothly', async function () {
            const {exists, inst, restartNginx, ui} = stub();
            exists.returns(true);
            ui.sudo.rejects();

            try {
                await inst.uninstall(instance);
            } catch (error) {
                expect(ui.sudo.callCount).to.equal(1);
                expect(error).to.be.an.instanceof(errors.CliError);
                expect(error.message).to.match(/Nginx config file/);
                expect(restartNginx.calledOnce).to.be.false;
                return;
            }

            expect(false, 'A rejection should have happened').to.be.true;
        });
    });

    describe('restartNginx', function () {
        const sudo = sinon.stub();
        const inst = new Nginx({sudo}, {}, {}, '/some/dir');

        afterEach(() => sudo.reset());

        it('Soft reloads nginx', function () {
            sudo.resolves();

            return inst.restartNginx().then(() => {
                expect(sudo.calledOnce).to.be.true;
                expect(sudo.calledWithExactly(['nginx', '-s', 'reload'])).to.be.true;
            });
        });

        it('throws an error when nginx does', function () {
            const err = new Error('ssl error');
            sudo.rejects(err);

            return inst
                .restartNginx()
                .then(() => {
                    expect(false, 'An error should have been thrown').to.be.true;
                })
                .catch(error => {
                    expect(sudo.calledOnce).to.be.true;
                    expect(sudo.calledWithExactly(['nginx', '-s', 'reload'])).to.be.true;
                    expect(error).to.be.an.instanceof(errors.CliError);
                    expect(error.message).to.equal('Failed to restart Nginx.');
                });
        });
    });

    it('isSupported fn', async function () {
        const services = sinon.stub().resolves([{name: 'nginx'}]);
        const ProxiedNginx = proxyquire(modulePath, {systeminformation: {services}});
        const inst = new ProxiedNginx({}, {}, {}, '/some/dir');

        expect(await inst.isSupported()).to.be.true;
        expect(services.calledOnce).to.be.true;

        services.reset();
        services.rejects(new Error('test error'));
        expect(await inst.isSupported()).to.be.false;
        expect(services.calledOnce).to.be.true;
    });
});
