#
# This file is the default set of rules to compile a Pebble application.
#
# Feel free to customize this to your needs.
#
import os
import os.path
import shutil
import zipfile

top = '.'
out = 'build'


def options(ctx):
    ctx.load('pebble_sdk')


def configure(ctx):
    """
    This method is used to configure your build. ctx.load(`pebble_sdk`) automatically configures
    a build for each valid platform in `targetPlatforms`. Platform-specific configuration: add your
    change after calling ctx.load('pebble_sdk') and make sure to set the correct environment first.
    Universal configuration: add your change prior to calling ctx.load('pebble_sdk').
    """
    ctx.load('pebble_sdk')


def strip_source_map_from_bundle(bld):
    # With enableMultiJS the SDK bundler always ships pebble-js-app.js.map in
    # the .pbw (it was 1.18 MB, over half the stored-uncompressed bundle).
    # Nothing at install or runtime reads it -- the phone JS engine ignores
    # the sourceMappingURL comment without devtools attached -- so rewrite
    # each .pbw without the map entry (and without the now-dangling comment
    # in its copy of the JS). The map stays in build/ as a symbolication
    # artifact for the on-disk pebble-js-app.js.
    for name in sorted(os.listdir(bld.out_dir)):
        if not name.endswith('.pbw'):
            continue
        pbw_path = os.path.join(bld.out_dir, name)
        with zipfile.ZipFile(pbw_path) as bundle:
            if 'pebble-js-app.js.map' not in bundle.namelist():
                continue
            tmp_path = pbw_path + '.tmp'
            with zipfile.ZipFile(tmp_path, 'w') as stripped:
                for entry in bundle.infolist():
                    if entry.filename == 'pebble-js-app.js.map':
                        continue
                    data = bundle.read(entry.filename)
                    if entry.filename == 'pebble-js-app.js':
                        data = data.replace(
                            b'\n//# sourceMappingURL=pebble-js-app.js.map', b'')
                    info = zipfile.ZipInfo(entry.filename, date_time=entry.date_time)
                    info.external_attr = entry.external_attr
                    stripped.writestr(info, data)
        shutil.move(tmp_path, pbw_path)
        print(f'Stripped pebble-js-app.js.map from {name}')


def build(ctx):
    ctx.load('pebble_sdk')

    build_worker = os.path.exists('worker_src')
    binaries = []

    cached_env = ctx.env
    for platform in ctx.env.TARGET_PLATFORMS:
        ctx.env = ctx.all_envs[platform]
        ctx.set_group(ctx.env.PLATFORM_NAME)
        app_elf = '{}/pebble-app.elf'.format(ctx.env.BUILD_DIR)
        ctx.pbl_build(source=ctx.path.ant_glob('src/c/**/*.c'), target=app_elf, bin_type='app')

        if build_worker:
            worker_elf = '{}/pebble-worker.elf'.format(ctx.env.BUILD_DIR)
            binaries.append({'platform': platform, 'app_elf': app_elf, 'worker_elf': worker_elf})
            ctx.pbl_build(source=ctx.path.ant_glob('worker_src/c/**/*.c'),
                          target=worker_elf,
                          bin_type='worker')
        else:
            binaries.append({'platform': platform, 'app_elf': app_elf})
    ctx.env = cached_env

    # Logging is on for normal development. A production build can remove all
    # log output with: TINY_AGENT_LOG=0 pebble build. CloudPebble can set the
    # same variable in its PebbleKit JS environment; log.js reads that inlined
    # process.env value before falling back to this generated module.
    log_enabled = os.environ.get('TINY_AGENT_LOG', '1').strip().lower() not in (
        '0', 'false', 'off', 'no'
    )
    with open(os.path.join('src', 'pkjs', 'agent', 'log-config.js'), 'w') as config_file:
        config_file.write('module.exports = { enabled: %s };\n' % (
            'true' if log_enabled else 'false'
        ))

    ctx.set_group('bundle')
    ctx.pbl_bundle(binaries=binaries,
                   js=ctx.path.ant_glob(['src/pkjs/**/*.js',
                                         'src/pkjs/**/*.json',
                                         'src/common/**/*.js']),
                   js_entry_file='src/pkjs/index.js')
    ctx.add_post_fun(strip_source_map_from_bundle)
