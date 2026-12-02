// Lockfile anchoring: mapping an osv-scanner (package, version) pair to the
// lines of its lockfile entry so the changed-line filter keeps only touched
// dependencies.
//
// Failure cases, written before the implementation:
//   1. A raw substring name match anchors `lodash` onto `lodash-es` or
//      `lodash.debounce`, or anchors a short name (`net`, `tar`) onto words
//      like `integrity` or `target`.
//   2. A blind line window crosses an entry boundary into a neighbouring
//      package or includes a closing delimiter line (`},`) edited when a
//      sibling is appended.
//   3. A single-line root dependency declaration (`"lodash": "4.17.15",`)
//      edited when npm adds a sibling hijacks the anchor from the untouched
//      multi-line `"node_modules/lodash": { ... }` block (Case B).
//   4. Preferring multi-line entries breaks single-line minified lockfiles
//      (`package-lock.json`, `bun.lock`, `packages.config`, `conan.lock`,
//      `stack.yaml.lock`).
//   5. Stopping at the first line holding the version breaks `yarn.lock`,
//      whose header (`lodash@^4.17.15:`) already carries the version, so a
//      bump on the `version` line inside the entry misses the anchor.
//   6. Sibling-indent formats (`composer.lock`, `pom.xml`) fail because
//      name/artifact and version sit at the same indent inside an enclosing
//      object or `<dependency>`.
//   7. TOML header formats (`Cargo.lock`, `poetry.lock`, `pdm.lock`,
//      `uv.lock`, `pylock.toml`) merge a `[[package]]` entry with a nested
//      `[package.dependencies]` subtable or include the separator blank line
//      before a newly appended `[[package]]`.
//   8. Colon-separated Maven/Gradle names (`group:artifact`) fail on
//      `pom.xml`, `gradle.lockfile`, `buildscript-gradle.lockfile` or
//      `gradle/verification-metadata.xml`, or match another artifact in the
//      same group.
//   9. `go.mod` matches `github.com/a/b` against `github.com/a/b/v2`, or
//      fails when osv-scanner strips the leading `v` from `v1.2.3` (or keeps
//      `v` on `composer.lock`).
//  10. `*.deps.json`, `conan.lock` and `pnpm-lock.yaml` v5 fail when `/`
//      follows the package name, or `cabal.project.freeze` fails on `any.`,
//      or `stack.yaml.lock` fails on `<name>-<version>@sha256:...`.
//  11. Python lockfiles (`requirements*.txt`, `Pipfile.lock`, `poetry.lock`,
//      `pdm.lock`, `uv.lock`, `pylock.toml`) fail to match when osv-scanner
//      2.6.0 emits a PEP 503 normalized name (`foo-bar`) for `Foo_Bar` or
//      `Foo.Bar`.
//  12. An unmatched package or empty/null lockfile falls back to a blind
//      7-line window or line 1 instead of returning `null`.
//  13. Gemfile.lock and gems.locked platform suffixes (`-arm64-darwin`,
//      `-x86_64-linux`, `-java`, `-x64-mingw-ucrt`) fail to match the bare
//      version osv-scanner reports, while version prefixes (`1.13.1`) must
//      still not match `1.13.10`.
//  14. Indent-family entries whose package name sits on a child property
//      line rather than the opening line (such as a package-lock.json v3
//      alias with `"name"` and `"version"` siblings) span only that single
//      property line and miss the sibling version, while Case B must still
//      prefer multi-line entries over single-line dependency mentions.
//  15. Header-family lockfiles (Cargo.lock, poetry.lock, pdm.lock, uv.lock,
//      pylock.toml) match a package name inside another package's dependencies
//      (such as Cargo `dependencies = ["openssl 0.10.55"]`, pdm
//      `"urllib3<3,>=1.21.1"`, or uv `{ name = "urllib3" }`), anchoring onto
//      the parent block when only the parent changes.
//  16. Gemfile.lock and gems.locked tie a leaf spec line (`    rack (2.2.3)`)
//      with another gem's dependency constraint line (`      rack (~> 2.2.3)`
//      or any comparison operator `~>`, `>=`, `<=`, `>`, `<`, `=`, `!=`),
//      letting the constraint line win when the parent changes.
//  17. Header-family lockfiles (Cargo.lock, poetry.lock, pdm.lock, uv.lock,
//      pylock.toml) span past the package's `name` and `version` lines through
//      trailing fields (`source`, `checksum`, `dependencies`, `files`),
//      breaking exact-span merging with cargo-deny on Cargo.lock and falsely
//      counting edits to trailing fields of an untouched entry.

import { makeLineSet } from "../../../../tests/line-set.mjs";
import { describe, expect, it } from "vitest";
import { anchorInLockfile } from "./lockfile-anchor.js";

const lines = (text: string) => text.split("\n");

describe("anchorInLockfile combination table across format families", () => {
  const cases: {
    label: string;
    relPath: string;
    content: string;
    pkgName: string;
    pkgVersion: string;
    changed?: number[];
    expected: { start: number; end: number } | null;
  }[] = [
    {
      label: "indent: package-lock.json Case B prefers multi-line block over modified root comma (3)",
      relPath: "package-lock.json",
      content: [
        "{",
        '  "packages": {',
        '    "": {',
        '      "dependencies": {',
        '        "lodash": "4.17.15",',
        '        "lodash-es": "4.18.1"',
        "      }",
        "    },",
        '    "node_modules/lodash": {',
        '      "version": "4.17.15",',
        '      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.15.tgz"',
        "    },",
        '    "node_modules/lodash-es": {',
        '      "version": "4.18.1"',
        "    }",
        "  }",
        "}",
      ].join("\n"),
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      changed: [5, 6, 12, 13, 14, 15],
      expected: { start: 9, end: 11 },
    },
    {
      label: "indent: package-lock.json Case C rejects superstring package at same version (1)",
      relPath: "package-lock.json",
      content: [
        "{",
        '  "packages": {',
        '    "node_modules/lodash": {',
        '      "version": "4.17.15"',
        "    },",
        '    "node_modules/lodash-es": {',
        '      "version": "4.17.15"',
        "    }",
        "  }",
        "}",
      ].join("\n"),
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      changed: [5, 6, 7, 8],
      expected: { start: 3, end: 4 },
    },
    {
      label: "indent: package-lock.json 1-line minified fallback (4)",
      relPath: "package-lock.json",
      content: '{"packages":{"node_modules/lodash":{"version":"4.17.15"}}}',
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      changed: [1],
      expected: { start: 1, end: 1 },
    },
    {
      label: "indent: short package name net does not match integrity (1)",
      relPath: "package-lock.json",
      content: [
        "{",
        '  "packages": {',
        '    "node_modules/other": {',
        '      "version": "1.0.0",',
        '      "integrity": "sha512-net123"',
        "    }",
        "  }",
        "}",
      ].join("\n"),
      pkgName: "net",
      pkgVersion: "1.0.0",
      expected: null,
    },
    {
      label: "indent: yarn.lock spans whole entry so version-line bump matches even when header has version (5)",
      relPath: "yarn.lock",
      content: [
        "# yarn lockfile v1",
        "",
        "lodash-es@^4.18.1:",
        '  version "4.18.1"',
        '  resolved "https://registry.yarnpkg.com/lodash-es/-/lodash-es-4.18.1.tgz"',
        "",
        "lodash@^4.17.15:",
        '  version "4.17.15"',
        '  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.15.tgz"',
      ].join("\n"),
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      changed: [8],
      expected: { start: 7, end: 9 },
    },
    {
      label: "indent: pnpm-lock.yaml v5 allows slash after name (10)",
      relPath: "pnpm-lock.yaml",
      content: [
        "lockfileVersion: 5.4",
        "packages:",
        "  /lodash/4.17.15:",
        "    resolution: {integrity: sha512-abc}",
        "  /lodash-es/4.17.15:",
        "    resolution: {integrity: sha512-def}",
      ].join("\n"),
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      changed: [5, 6],
      expected: { start: 3, end: 4 },
    },
    {
      label: "indent: pnpm-lock.yaml v6 with leading slash and @version (10)",
      relPath: "pnpm-lock.yaml",
      content: [
        "lockfileVersion: '6.0'",
        "packages:",
        "  /lodash@4.17.15:",
        "    resolution: {integrity: sha512-abc}",
      ].join("\n"),
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      expected: { start: 3, end: 4 },
    },
    {
      label: "indent: pnpm-lock.yaml v9 prefers touched entry over untouched one",
      relPath: "pnpm-lock.yaml",
      content: [
        "lockfileVersion: '9.0'",
        "importers:",
        "  .:",
        "    dependencies:",
        "      lodash:",
        "        specifier: ^4.17.15",
        "        version: 4.17.15",
        "packages:",
        "  lodash@4.17.15:",
        "    resolution: {integrity: sha512-abc}",
      ].join("\n"),
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      changed: [9, 10],
      expected: { start: 9, end: 10 },
    },
    {
      label: "indent: bun.lock single-line tuple entry (4)",
      relPath: "bun.lock",
      content: [
        "{",
        '  "packages": {',
        '    "lodash": ["lodash@4.17.15", "", {}, "sha512-abc"],',
        '    "lodash-es": ["lodash-es@4.17.15", "", {}, "sha512-def"],',
        "  },",
        "}",
      ].join("\n"),
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      changed: [4],
      expected: { start: 3, end: 3 },
    },
    {
      label: "indent: Gemfile.lock 4-space spec vs 6-space sub-dependency (2)",
      relPath: "Gemfile.lock",
      content: [
        "GEM",
        "  specs:",
        "    rack (2.2.7)",
        "    rack-test (2.1.0)",
        "      rack (>= 1.3)",
      ].join("\n"),
      pkgName: "rack",
      pkgVersion: "2.2.7",
      changed: [4, 5],
      expected: { start: 3, end: 3 },
    },
    {
      label: "indent: *.deps.json allows trailing slash after package name (10)",
      relPath: "bin/MyApp.deps.json",
      content: [
        "{",
        '  "libraries": {',
        '    "Newtonsoft.Json/13.0.1": {',
        '      "type": "package"',
        "    },",
        '    "Newtonsoft.Json.Bson/13.0.1": {',
        '      "type": "package"',
        "    }",
        "  }",
        "}",
      ].join("\n"),
      pkgName: "Newtonsoft.Json",
      pkgVersion: "13.0.1",
      changed: [6, 7],
      expected: { start: 3, end: 4 },
    },
    {
      label: "indent: conan.lock allows trailing slash after package name (10)",
      relPath: "conan.lock",
      content: [
        "{",
        '  "requires": [',
        '    "zlib/1.2.13#abc123",',
        '    "zlib-ng/1.2.13#def456"',
        "  ]",
        "}",
      ].join("\n"),
      pkgName: "zlib",
      pkgVersion: "1.2.13",
      changed: [4],
      expected: { start: 3, end: 3 },
    },
    {
      label: "indent: stack.yaml.lock allows dash before version without matching superstring (10)",
      relPath: "stack.yaml.lock",
      content: [
        "packages:",
        "- completed:",
        "    hackage: aeson-2.1.2.1@sha256:aaa,100",
        "- completed:",
        "    hackage: aeson-pretty-2.1.2.1@sha256:bbb,200",
      ].join("\n"),
      pkgName: "aeson",
      pkgVersion: "2.1.2.1",
      changed: [5],
      expected: { start: 3, end: 3 },
    },
    {
      label: "indent: gradle/verification-metadata.xml group:artifact match (8)",
      relPath: "gradle/verification-metadata.xml",
      content: [
        "<verification-metadata>",
        "   <components>",
        '      <component group="org.apache.logging.log4j" name="log4j-core" version="2.14.1">',
        '         <artifact name="log4j-core-2.14.1.jar">',
        '            <sha256 value="abc"/>',
        "         </artifact>",
        "      </component>",
        '      <component group="org.apache.logging.log4j" name="log4j-api" version="2.14.1">',
        '         <artifact name="log4j-api-2.14.1.jar">',
        '            <sha256 value="def"/>',
        "         </artifact>",
        "      </component>",
        "   </components>",
        "</verification-metadata>",
      ].join("\n"),
      pkgName: "org.apache.logging.log4j:log4j-core",
      pkgVersion: "2.14.1",
      changed: [8, 9, 10],
      expected: { start: 3, end: 6 },
    },
    {
      label: "indent: Pipfile.lock PEP 503 name normalization (11)",
      relPath: "Pipfile.lock",
      content: [
        "{",
        '  "default": {',
        '    "Foo_Bar": {',
        '      "version": "==1.0.0"',
        "    }",
        "  }",
        "}",
      ].join("\n"),
      pkgName: "foo-bar",
      pkgVersion: "1.0.0",
      expected: { start: 3, end: 4 },
    },
    {
      label: "siblings: composer.lock matches same-indent name and v-prefixed version inside object (6, 9)",
      relPath: "composer.lock",
      content: [
        "{",
        '    "packages": [',
        "        {",
        '            "name": "monolog/monolog",',
        '            "version": "v2.9.1",',
        '            "type": "library"',
        "        },",
        "        {",
        '            "name": "monolog/monolog-extra",',
        '            "version": "v2.9.1"',
        "        }",
        "    ]",
        "}",
      ].join("\n"),
      pkgName: "monolog/monolog",
      pkgVersion: "2.9.1",
      changed: [9, 10],
      expected: { start: 4, end: 6 },
    },
    {
      label: "siblings: composer.lock version with leading v matches unprefixed lockfile version (9)",
      relPath: "composer.lock",
      content: [
        "{",
        '    "packages": [',
        "        {",
        '            "version": "2.9.1",',
        '            "name": "monolog/monolog"',
        "        }",
        "    ]",
        "}",
      ].join("\n"),
      pkgName: "monolog/monolog",
      pkgVersion: "v2.9.1",
      expected: { start: 4, end: 5 },
    },
    {
      label: "siblings: pom.xml group:artifact matches enclosed dependency without crossing into sibling (6, 8)",
      relPath: "pom.xml",
      content: [
        "<project>",
        "  <dependencies>",
        "    <dependency>",
        "      <groupId>org.apache.logging.log4j</groupId>",
        "      <artifactId>log4j-core</artifactId>",
        "      <version>2.14.1</version>",
        "    </dependency>",
        "    <dependency>",
        "      <groupId>org.apache.logging.log4j</groupId>",
        "      <artifactId>log4j-api</artifactId>",
        "      <version>2.14.1</version>",
        "    </dependency>",
        "  </dependencies>",
        "</project>",
      ].join("\n"),
      pkgName: "org.apache.logging.log4j:log4j-core",
      pkgVersion: "2.14.1",
      changed: [9, 10, 11],
      expected: { start: 4, end: 6 },
    },
    {
      label: "siblings: pom.xml property placeholder returns null when resolved version is absent (12)",
      relPath: "pom.xml",
      content: [
        "<project>",
        "  <properties>",
        "    <log4j.version>2.14.1</log4j.version>",
        "  </properties>",
        "  <dependencies>",
        "    <dependency>",
        "      <groupId>org.apache.logging.log4j</groupId>",
        "      <artifactId>log4j-core</artifactId>",
        "      <version>${log4j.version}</version>",
        "    </dependency>",
        "  </dependencies>",
        "</project>",
      ].join("\n"),
      pkgName: "org.apache.logging.log4j:log4j-core",
      pkgVersion: "2.14.1",
      expected: null,
    },
    {
      label: "siblings: minified 1-line composer.lock stays on line 1 (4, 6)",
      relPath: "composer.lock",
      content: '{"packages":[{"name":"monolog/monolog","version":"v2.9.1"}]}',
      pkgName: "monolog/monolog",
      pkgVersion: "v2.9.1",
      expected: { start: 1, end: 1 },
    },
    {
      label: "header: Cargo.lock stops before next header, ignores serde_json sub-dep, and trims separator blank line (7)",
      relPath: "Cargo.lock",
      content: [
        "version = 3",
        "",
        "[[package]]",
        'name = "serde"',
        'version = "1.0.1"',
        "",
        "[[package]]",
        'name = "serde_json"',
        'version = "1.0.100"',
        "dependencies = [",
        ' "serde",',
        "]",
      ].join("\n"),
      pkgName: "serde",
      pkgVersion: "1.0.1",
      changed: [6, 7, 8, 9, 10, 11, 12],
      expected: { start: 4, end: 5 },
    },
    {
      label: "header: poetry.lock stops before nested [package.dependencies] subtable and normalizes PEP 503 (7, 11)",
      relPath: "poetry.lock",
      content: [
        "[[package]]",
        'name = "Foo.Bar"',
        'version = "1.0.0"',
        "",
        "[package.dependencies]",
        'other = "^2.0"',
      ].join("\n"),
      pkgName: "foo-bar",
      pkgVersion: "1.0.0",
      changed: [5, 6],
      expected: { start: 2, end: 3 },
    },
    {
      label: "header: uv.lock and pylock.toml normalize PEP 503 names (7, 11)",
      relPath: "pylock.toml",
      content: [
        "[[packages]]",
        'name = "foo__bar"',
        'version = "1.0.0"',
      ].join("\n"),
      pkgName: "foo-bar",
      pkgVersion: "1.0.0",
      expected: { start: 2, end: 3 },
    },
    {
      label: "line: go.mod distinguishes github.com/a/b from github.com/a/b/v2 and matches leading v (9)",
      relPath: "go.mod",
      content: [
        "module example.com/app",
        "require (",
        "\tgithub.com/a/b v1.2.3",
        "\tgithub.com/a/b/v2 v1.2.3",
        ")",
      ].join("\n"),
      pkgName: "github.com/a/b",
      pkgVersion: "1.2.3",
      changed: [4],
      expected: { start: 3, end: 3 },
    },
    {
      label: "line: gradle.lockfile matches group:artifact and version on one line (8)",
      relPath: "gradle.lockfile",
      content: [
        "org.apache.logging.log4j:log4j-core:2.14.1=compileClasspath",
        "org.apache.logging.log4j:log4j-api:2.14.1=compileClasspath",
      ].join("\n"),
      pkgName: "org.apache.logging.log4j:log4j-core",
      pkgVersion: "2.14.1",
      changed: [2],
      expected: { start: 1, end: 1 },
    },
    {
      label: "line: cabal.project.freeze allows any. prefix without matching superstring (10)",
      relPath: "cabal.project.freeze",
      content: [
        "constraints: any.aeson ==2.1.2.1,",
        "             any.aeson-pretty ==2.1.2.1,",
        "             company.aeson ==2.1.2.1",
      ].join("\n"),
      pkgName: "aeson",
      pkgVersion: "2.1.2.1",
      changed: [2, 3],
      expected: { start: 1, end: 1 },
    },
    {
      label: "line: requirements-dev.txt PEP 503 name and no substring bleed (11)",
      relPath: "requirements-dev.txt",
      content: [
        "Foo_Bar==1.0.0",
        "Foo_Bar_Extra==1.0.0",
      ].join("\n"),
      pkgName: "foo-bar",
      pkgVersion: "1.0.0",
      changed: [2],
      expected: { start: 1, end: 1 },
    },
    {
      label: "line: mix.lock matches name and version on one line",
      relPath: "mix.lock",
      content: [
        "%{",
        '  "plug": {:hex, :plug, "1.14.0", "abc", [:mix], [], "hexpm", "def"},',
        '  "plug_crypto": {:hex, :plug_crypto, "1.14.0", "ghi", [:mix], [], "hexpm", "jkl"},',
        "}",
      ].join("\n"),
      pkgName: "plug",
      pkgVersion: "1.14.0",
      changed: [3],
      expected: { start: 2, end: 2 },
    },
    {
      label: "unmatched: returns null when version mismatches instead of blind 7-line fallback (12)",
      relPath: "package-lock.json",
      content: [
        "{",
        '  "packages": {',
        '    "node_modules/lodash": {',
        '      "version": "4.18.1"',
        "    }",
        "  }",
        "}",
      ].join("\n"),
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      expected: null,
    },
    {
      label: "unmatched: returns null when lockfile lines are empty (12)",
      relPath: "package-lock.json",
      content: "",
      pkgName: "lodash",
      pkgVersion: "4.17.15",
      expected: null,
    },
  ];

  for (const c of cases) {
    it(c.label, () => {
      const changed = c.changed ? makeLineSet(c.changed) : undefined;
      expect(anchorInLockfile(c.relPath, c.content ? lines(c.content) : [], c.pkgName, c.pkgVersion, changed)).toEqual(c.expected);
    });
  }

  it("returns null for null lockfile lines or empty package name (12)", () => {
    expect(anchorInLockfile("package-lock.json", null, "lodash", "4.17.15")).toBeNull();
    expect(anchorInLockfile("package-lock.json", ['"lodash": "4.17.15"'], "", "4.17.15")).toBeNull();
  });

  it("matches by name alone when pkgVersion is empty", () => {
    expect(anchorInLockfile("go.mod", ["require github.com/a/b v1.2.3"], "github.com/a/b", "")).toEqual({ start: 1, end: 1 });
  });

  it("matches Gemfile.lock and gems.locked platform suffixes without matching version prefixes (13)", () => {
    const gemfileLock = [
      "GEM",
      "  remote: https://rubygems.org/",
      "  specs:",
      "    nokogiri (1.13.10-arm64-darwin)",
      "      racc (~> 1.4)",
      "    nokogiri (1.13.10-x86_64-linux)",
      "      racc (~> 1.4)",
      "    nokogiri (1.13.10-java)",
      "      racc (~> 1.4)",
      "    nokogiri (1.13.10-x64-mingw-ucrt)",
      "      racc (~> 1.4)",
    ];
    expect(anchorInLockfile("Gemfile.lock", gemfileLock, "nokogiri", "1.13.10", makeLineSet([4]))).toEqual({ start: 4, end: 5 });
    expect(anchorInLockfile("Gemfile.lock", gemfileLock, "nokogiri", "1.13.10", makeLineSet([6]))).toEqual({ start: 6, end: 7 });
    expect(anchorInLockfile("Gemfile.lock", gemfileLock, "nokogiri", "1.13.10", makeLineSet([8]))).toEqual({ start: 8, end: 9 });
    expect(anchorInLockfile("Gemfile.lock", gemfileLock, "nokogiri", "1.13.10", makeLineSet([10]))).toEqual({ start: 10, end: 11 });
    expect(anchorInLockfile("gems.locked", gemfileLock, "nokogiri", "1.13.10", makeLineSet([6]))).toEqual({ start: 6, end: 7 });
    // Prefix version 1.13.1 must not match 1.13.10-arm64-darwin.
    expect(anchorInLockfile("Gemfile.lock", gemfileLock, "nokogiri", "1.13.1")).toBeNull();
    // Non-Ruby lockfiles still reject SemVer pre-release suffixes after `-`.
    const pkgLock = [
      "{",
      '  "packages": {',
      '    "node_modules/nokogiri": {',
      '      "version": "1.13.10-alpha.1"',
      "    }",
      "  }",
      "}",
    ];
    expect(anchorInLockfile("package-lock.json", pkgLock, "nokogiri", "1.13.10")).toBeNull();
  });

  it("bounds indent-family alias entries by their enclosing block without breaking Case B or leaking across blocks (14)", () => {
    const aliasLock = [
      "{",
      '  "name": "wrap-ansi",',
      '  "version": "1.0.0",',
      '  "lockfileVersion": 3,',
      '  "packages": {',
      '    "": {',
      '      "name": "wrap-ansi",',
      '      "version": "1.0.0",',
      '      "dependencies": {',
      '        "wrap-ansi-cjs": "npm:wrap-ansi@7.0.0",',
      '        "lodash": "^4.0.0",',
      '        "other": "4.17.15"',
      "      }",
      "    },",
      '    "node_modules/wrap-ansi-cjs": {',
      '      "name": "wrap-ansi",',
      '      "version": "7.0.0",',
      '      "dependencies": {',
      '        "ansi-styles": "^4.0.0"',
      "      }",
      "    },",
      '    "node_modules/other": {',
      '      "version": "4.17.15"',
      "    }",
      "  }",
      "}",
    ];
    // Alias entry spans from opening line (15) through last child (20), excluding closing brace (21).
    expect(anchorInLockfile("package-lock.json", aliasLock, "wrap-ansi", "7.0.0", makeLineSet([16, 17]))).toEqual({ start: 15, end: 20 });
    // Case B for aliases: a modified comma on the root dependency line (10) stays beaten by the multi-line entry (15..20).
    expect(anchorInLockfile("package-lock.json", aliasLock, "wrap-ansi", "7.0.0", makeLineSet([10, 21, 22, 23]))).toEqual({ start: 15, end: 20 });
    // Sibling dependency `"lodash": "^4.0.0"` must not expand to `"dependencies"` and match sibling `"other": "4.17.15"`.
    expect(anchorInLockfile("package-lock.json", aliasLock, "lodash", "4.17.15")).toBeNull();

    // Version before name inside an alias entry still bounds the enclosing entry.
    const versionFirst = [
      "{",
      '  "packages": {',
      '    "node_modules/wrap-ansi-cjs": {',
      '      "version": "7.0.0",',
      '      "name": "wrap-ansi"',
      "    }",
      "  }",
      "}",
    ];
    expect(anchorInLockfile("package-lock.json", versionFirst, "wrap-ansi", "7.0.0", makeLineSet([4]))).toEqual({ start: 3, end: 5 });

    // General across indent-family YAML lockfiles: pnpm-lock.yaml v6 alias property inside entry.
    const pnpmAlias = [
      "packages:",
      "  /wrap-ansi-cjs@7.0.0:",
      "    resolution: {integrity: sha512-abc}",
      "    name: wrap-ansi",
      "    version: 7.0.0",
    ];
    expect(anchorInLockfile("pnpm-lock.yaml", pnpmAlias, "wrap-ansi", "7.0.0", makeLineSet([4, 5]))).toEqual({ start: 2, end: 5 });
  });

  it("anchors header-family lockfiles only on top-level name declarations, ignoring dependency mentions in parent blocks (15)", () => {
    // Cargo.lock: single-line and multi-line dependencies array naming "openssl 0.10.55" in parent.
    const cargoInline = [
      "version = 3",
      "",
      "[[package]]",
      'name = "parent"',
      'version = "2.0.0"',
      'dependencies = ["openssl 0.10.55"]',
      "",
      "[[package]]",
      'name = "openssl"',
      'version = "0.10.55"',
    ];
    expect(anchorInLockfile("Cargo.lock", cargoInline, "openssl", "0.10.55", makeLineSet([5]))).toEqual({ start: 9, end: 10 });

    const cargoMultiline = [
      "version = 3",
      "",
      "[[package]]",
      'name = "parent"',
      'version = "2.0.0"',
      "dependencies = [",
      ' "openssl 0.10.55",',
      "]",
      "",
      "[[package]]",
      'name = "openssl"',
      'version = "0.10.55"',
    ];
    expect(anchorInLockfile("Cargo.lock", cargoMultiline, "openssl", "0.10.55", makeLineSet([5]))).toEqual({ start: 11, end: 12 });
    // Dependency mention alone with no matching package block never anchors onto the parent.
    expect(anchorInLockfile("Cargo.lock", cargoMultiline.slice(0, 8), "openssl", "0.10.55", makeLineSet([5]))).toBeNull();

    // pdm.lock: dependency constraint string inside parent's dependencies array.
    const pdmLock = [
      "[[package]]",
      'name = "requests"',
      'version = "2.31.0"',
      "dependencies = [",
      '    "urllib3<3,>=1.21.1",',
      "]",
      "",
      "[[package]]",
      'name = "urllib3"',
      'version = "1.21.1"',
    ];
    expect(anchorInLockfile("pdm.lock", pdmLock, "urllib3", "1.21.1", makeLineSet([3]))).toEqual({ start: 9, end: 10 });

    // uv.lock: inline table `{ name = "urllib3" }` inside parent's dependencies array.
    const uvLock = [
      "[[package]]",
      'name = "requests"',
      'version = "1.26.18"',
      "dependencies = [",
      '    { name = "urllib3" },',
      "]",
      "",
      "[[package]]",
      'name = "urllib3"',
      'version = "1.26.18"',
    ];
    expect(anchorInLockfile("uv.lock", uvLock, "urllib3", "1.26.18", makeLineSet([3]))).toEqual({ start: 9, end: 10 });

    // uv.lock: inline table with both name and version in a parent of another version, and multiline inline table.
    const uvInlineWithVersion = [
      "[[package]]",
      'name = "requests"',
      'version = "2.31.0"',
      "dependencies = [",
      '    { name = "urllib3", version = "1.26.18" },',
      "]",
      "",
      "[[package]]",
      'name = "other"',
      'version = "1.0.0"',
      "dependencies = [",
      "    {",
      '        name = "urllib3",',
      '        version = "1.26.18",',
      "    },",
      "]",
      "",
      "[[package]]",
      'name = "urllib3"',
      'version = "1.26.18"',
    ];
    expect(anchorInLockfile("uv.lock", uvInlineWithVersion, "urllib3", "1.26.18", makeLineSet([3, 10]))).toEqual({ start: 19, end: 20 });

    // poetry.lock and pylock.toml follow the same header-family rule.
    const poetryLock = [
      "[[package]]",
      'name = "requests"',
      'version = "1.26.18"',
      'description = "uses urllib3"',
      "",
      "[[package]]",
      'name = "urllib3"',
      'version = "1.26.18"',
    ];
    expect(anchorInLockfile("poetry.lock", poetryLock, "urllib3", "1.26.18", makeLineSet([3]))).toEqual({ start: 7, end: 8 });

    const pylock = [
      "[[packages]]",
      'name = "requests"',
      'version = "1.26.18"',
      'dependencies = [{ name = "urllib3" }]',
      "",
      "[[packages]]",
      'name = "urllib3"',
      'version = "1.26.18"',
    ];
    expect(anchorInLockfile("pylock.toml", pylock, "urllib3", "1.26.18", makeLineSet([3]))).toEqual({ start: 7, end: 8 });
  });

  it("never anchors Gemfile.lock or gems.locked onto dependency constraint lines with comparison operators (16)", () => {
    const ops = ["~>", ">=", "<=", ">", "<", "=", "!="];
    for (const file of ["Gemfile.lock", "gems.locked"]) {
      for (const op of ops) {
        const gemfileLock = [
          "GEM",
          "  remote: https://rubygems.org/",
          "  specs:",
          "    rack (2.2.3)",
          "    sinatra (3.0.0)",
          `      rack (${op} 2.2.3)`,
          "",
          "DEPENDENCIES",
          `  rack (${op} 2.2.3)`,
          "  sinatra",
        ];
        // Changing sinatra and its rack constraint (lines 5-6) or DEPENDENCIES (line 9) must anchor to the untouched leaf spec (line 4).
        expect(anchorInLockfile(file, gemfileLock, "rack", "2.2.3", makeLineSet([5, 6, 9])), `${file} ${op}`).toEqual({ start: 4, end: 4 });
        // Changing rack's own leaf spec line still anchors to line 4.
        expect(anchorInLockfile(file, gemfileLock, "rack", "2.2.3", makeLineSet([4])), `${file} ${op} own line`).toEqual({ start: 4, end: 4 });
      }
    }

    // Compound constraint line and constraint-only mention (no resolved entry) never anchor.
    const compoundAndConstraintOnly = [
      "GEM",
      "  specs:",
      "    sinatra (3.0.0)",
      "      rack (~> 2.2, >= 2.2.3)",
    ];
    expect(anchorInLockfile("Gemfile.lock", compoundAndConstraintOnly, "rack", "2.2.3", makeLineSet([3, 4]))).toBeNull();

    // A bumped gem spec whose child constraint mentions the old vulnerable version must not match the old advisory.
    const bumpedParentWithChildConstraint = [
      "GEM",
      "  specs:",
      "    rack (2.2.8)",
      "      other (~> 2.2.3)",
    ];
    expect(anchorInLockfile("Gemfile.lock", bumpedParentWithChildConstraint, "rack", "2.2.3", makeLineSet([3]))).toBeNull();
  });

  it("spans header-family entries from name line to version line only, excluding trailing fields (17)", () => {
    const cargoWithTrailing = [
      "# This file is automatically @generated by Cargo.",
      "# It is not intended for manual editing.",
      "version = 4",
      "",
      "[[package]]",
      'name = "smallvec"',
      'version = "1.6.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      'checksum = "1a55ca5f3b68e41c979bf8c46a6f1da892ca4db8f94023ce0bd32407573b1ac0"',
      "dependencies = [",
      ' "other",',
      "]",
    ];
    expect(anchorInLockfile("Cargo.lock", cargoWithTrailing, "smallvec", "1.6.0")).toEqual({ start: 6, end: 7 });

    // Version declared before name still spans [versionLine, nameLine] without trailing fields.
    const versionFirst = [
      "[[package]]",
      'version = "1.6.0"',
      'name = "smallvec"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      'checksum = "abc"',
    ];
    expect(anchorInLockfile("Cargo.lock", versionFirst, "smallvec", "1.6.0")).toEqual({ start: 2, end: 3 });

    // Python TOML lockfiles also stop at version rather than spanning trailing wheels/files/dependencies.
    const uvWithWheels = [
      "[[package]]",
      'name = "urllib3"',
      'version = "1.26.18"',
      'source = { registry = "https://pypi.org/simple" }',
      "wheels = [",
      '    { url = "https://files.pythonhosted.org/urllib3-1.26.18-py2.py3-none-any.whl" },',
      "]",
    ];
    expect(anchorInLockfile("uv.lock", uvWithWheels, "urllib3", "1.26.18")).toEqual({ start: 2, end: 3 });

    const poetryWithFiles = [
      "[[package]]",
      'name = "urllib3"',
      'version = "1.26.18"',
      'description = "HTTP library"',
      "files = [",
      '    {file = "urllib3-1.26.18.whl", hash = "sha256:abc"},',
      "]",
    ];
    expect(anchorInLockfile("poetry.lock", poetryWithFiles, "urllib3", "1.26.18")).toEqual({ start: 2, end: 3 });
  });
});
