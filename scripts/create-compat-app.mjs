// Creates the CI compatibility app that compiles a built @open-dcp Angular package with Angular 17 or 22.
// Usage: node scripts/create-compat-app.mjs <ng17|ng22> <outDir> [package]
//   package: the packed package (.tgz) or the built package folder (dist/...). Default: the only *.tgz in the
//   current folder, which is what the shared CI template (digitalclone/continuous-integration,
//   jobs/test/angular-compat.yml) provides: it packs the package into $CI_PROJECT_DIR and calls this script with
//   two arguments.
// Then, in <outDir>: npm install <path>/<packed package>.tgz && npm run build
//
// Generic for all DCP Angular component packages (nothing package-specific is hard-coded):
// - dependencies: Angular, Material/CDK, ngx-translate, ngx-permissions, zone.js and TypeScript come from the
//   profile below; all other peer dependencies of the built package are installed with the package's own range;
// - test code: every standalone component, directive and pipe exported by the package (read from its .d.ts files)
//   is imported into one component, and `import * as` keeps the whole package in the bundle. The Angular linker of
//   the profile's Angular version therefore links every declaration. Components are only imported, not rendered,
//   because many have required inputs.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const PROFILES = {
  ng17: {
    builder: '@angular-devkit/build-angular:application',
    angular: '17.3.12',
    material: '17.3.10',
    dependencies: {
      '@ngx-translate/core': '14.0.0',
      'ngx-permissions': '17.1.0',
      'zone.js': '0.14.10',
    },
    devDependencies: {
      '@angular-devkit/build-angular': '17.3.17',
      '@angular/cli': '17.3.17',
      '@angular/compiler-cli': '17.3.12',
      typescript: '5.4.5',
    },
  },
  ng22: {
    builder: '@angular/build:application',
    angular: '22.3.0',
    material: '22.3.0',
    dependencies: {
      '@ngx-translate/core': '18.1.0',
      'ngx-permissions': '19.0.0',
      'zone.js': '0.16.3',
    },
    devDependencies: {
      '@angular/build': '22.3.0',
      '@angular/cli': '22.3.0',
      '@angular/compiler-cli': '22.3.0',
      typescript: '6.0.3',
    },
  },
};
const ANGULAR_PACKAGES = ['animations', 'common', 'compiler', 'core', 'forms', 'platform-browser', 'router'];

const [profileName, outArg, packageArg] = process.argv.slice(2);
const profile = PROFILES[profileName];
if (!profile || !outArg) {
  console.error(`Usage: node scripts/create-compat-app.mjs <${Object.keys(PROFILES).join('|')}> <outDir> [package .tgz or dist folder]`);
  process.exit(1);
}
const out = resolve(outArg);

// The built package: a folder (dist/...) or a packed .tgz (extracted to a temporary folder).
function packageDir(arg) {
  let source = arg && resolve(arg);
  if (!source) {
    const archives = readdirSync(process.cwd()).filter(file => file.endsWith('.tgz'));
    if (archives.length !== 1) {
      throw new Error(`Expected exactly one *.tgz in ${process.cwd()}, found ${archives.length}. Pass the package explicitly.`);
    }
    source = resolve(archives[0]);
  }
  if (statSync(source).isDirectory()) return source;
  const target = mkdtempSync(join(tmpdir(), 'compat-package-'));
  execFileSync('tar', ['-xzf', source, '-C', target]);
  return join(target, 'package');
}
const dist = packageDir(packageArg);
const pkg = JSON.parse(readFileSync(join(dist, 'package.json'), 'utf8'));

// ---- dependencies --------------------------------------------------------------------------------------------
const dependencies = {
  ...Object.fromEntries(ANGULAR_PACKAGES.map(name => [`@angular/${name}`, profile.angular])),
  '@angular/material': profile.material,
  '@angular/cdk': profile.material,
  ...profile.dependencies,
  rxjs: '^7.8.2',
  tslib: '^2.3.0',
};
for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
  if (!(name in dependencies) && !name.startsWith('@angular/') && !name.startsWith('@types/')) {
    dependencies[name] = range;
  }
}

// Test-only override (CI/CD variable or local env), e.g. before the @open-dcp peers have a multi-version release:
//   COMPAT_DEPENDENCIES="@open-dcp/angular-services@17.5.0-develop-ng22-test.1 @open-dcp/angular-styles@17.2.0-develop-ng22-test.1"
// Pins these packages with npm `overrides`, which also replace the package's peer ranges (npm never accepts a
// prerelease for ranges like >=17.3.1). Peers of the other dependencies are still installed and checked.
// Not for regular pipelines.
const overrides = {};
for (const entry of (process.env.COMPAT_DEPENDENCIES ?? '').split(/[\s,]+/).filter(Boolean)) {
  const at = entry.lastIndexOf('@');
  if (at <= 0) throw new Error(`COMPAT_DEPENDENCIES: expected <name>@<version>, got "${entry}"`);
  overrides[entry.slice(0, at)] = entry.slice(at + 1);
}
Object.assign(dependencies, overrides);
if (Object.keys(overrides).length) {
  console.warn(`COMPAT_DEPENDENCIES set (test only), npm overrides: ${JSON.stringify(overrides)}`);
}

// ---- public standalone declarations (from the built .d.ts files) ---------------------------------------------
const OPEN = '{<[(';
const CLOSE = '}>])';

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (OPEN.includes(char)) {
      depth++;
    } else if (CLOSE.includes(char)) {
      depth--;
    } else if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current.trim());
  return parts;
}

// Type arguments of e.g. `i0.ɵɵComponentDeclaration<...>` as top-level strings.
function declarationArgs(source, kind) {
  const marker = `ɵɵ${kind}Declaration<`;
  const start = source.indexOf(marker);
  if (start < 0) return null;
  const begin = start + marker.length;
  let depth = 0;
  let quote = null;
  for (let i = begin; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (OPEN.includes(char)) {
      depth++;
    } else if (CLOSE.includes(char)) {
      if (depth === 0) return splitTopLevel(source.slice(begin, i));
      depth--;
    }
  }
  return null;
}

// Position of the `isStandalone` type argument in the Angular declaration types.
const STANDALONE_ARG = { Component: 7, Directive: 7, Pipe: 2 };
const standalone = new Set();
const visited = new Set();

function collect(file) {
  if (visited.has(file) || !existsSync(file)) return;
  visited.add(file);
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/export \* from ['"](\.[^'"]+)['"]/g)) {
    collect(resolve(dirname(file), match[1].replace(/\.js$/, '') + '.d.ts'));
  }
  for (const match of source.matchAll(/export declare class (\w+)[^{]*\{([\s\S]*?)\n\}/g)) {
    const [, name, body] = match;
    for (const [kind, position] of Object.entries(STANDALONE_ARG)) {
      const args = declarationArgs(body, kind);
      if (args && args[position] === 'true') standalone.add(name);
    }
  }
}
collect(join(dist, pkg.typings ?? pkg.types ?? 'index.d.ts'));
const imports = [...standalone].sort();
if (imports.length === 0) {
  console.warn(`No standalone components, directives or pipes found in ${pkg.name}; only the module import is checked.`);
}

// ---- app files -----------------------------------------------------------------------------------------------
const json = value => JSON.stringify(value, null, 2) + '\n';
const importBlock = imports.length ? `import {\n${imports.map(name => `  ${name},`).join('\n')}\n} from '${pkg.name}';\n` : '';
const importsArray = imports.length ? `\n${imports.map(name => `    ${name},`).join('\n')}\n  ` : '';

const files = {
  'package.json': json({
    name: `${pkg.name.replace(/^@/, '').replace('/', '-')}-compat-${profileName}`,
    private: true,
    scripts: { build: 'ng build' },
    dependencies,
    devDependencies: profile.devDependencies,
    ...(Object.keys(overrides).length ? { overrides } : {}),
  }),

  'angular.json': json({
    $schema: './node_modules/@angular/cli/lib/config/schema.json',
    version: 1,
    cli: { analytics: false },
    newProjectRoot: 'projects',
    projects: {
      compat: {
        projectType: 'application',
        root: '',
        sourceRoot: 'src',
        architect: {
          build: {
            builder: profile.builder,
            options: {
              outputPath: 'dist',
              index: 'src/index.html',
              browser: 'src/main.ts',
              polyfills: ['zone.js'],
              tsConfig: 'tsconfig.json',
              optimization: false,
              extractLicenses: false,
              sourceMap: false,
            },
          },
        },
      },
    },
  }),

  'tsconfig.json': json({
    compileOnSave: false,
    compilerOptions: {
      outDir: './out-tsc',
      strict: true,
      skipLibCheck: true,
      experimentalDecorators: true,
      useDefineForClassFields: false,
      moduleResolution: 'bundler',
      importHelpers: true,
      target: 'ES2022',
      module: 'ES2022',
      lib: ['ES2022', 'dom'],
      types: [],
    },
    files: ['src/main.ts'],
    angularCompilerOptions: {
      strictInjectionParameters: true,
      strictInputAccessModifiers: true,
      strictTemplates: true,
    },
  }),

  'src/index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${pkg.name} compat</title>
  <base href="/">
</head>
<body>
  <app-root></app-root>
</body>
</html>
`,

  'src/main.ts': `import { provideHttpClient } from '@angular/common/http';
import { provideZoneChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { AppComponent } from './app/app.component';

bootstrapApplication(AppComponent, {
  providers: [provideZoneChangeDetection(), provideRouter([]), provideHttpClient()],
}).catch((error: unknown) => console.error(error));
`,

  'src/app/app.component.ts': `import { Component } from '@angular/core';
import * as library from '${pkg.name}';
${importBlock}
// Keeps every export of the package in the bundle, so the Angular linker links all its declarations.
export const libraryExports = Object.keys(library);

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [${importsArray}],
  template: '<p>{{ exportCount }} exports</p>',
})
export class AppComponent {
  readonly exportCount = libraryExports.length;
}
`,
};

for (const [file, content] of Object.entries(files)) {
  const target = join(out, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}
console.log(`Created ${profileName} compat app for ${pkg.name} in ${out}`);
console.log(`${imports.length} standalone declarations: ${imports.join(', ')}`);
