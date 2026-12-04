// @vitest-environment node
/**
 * The engine patch (#35). The real script is fetched and patched at build
 * time, so these use a stand-in with the same anchors, and check what the
 * patch promises: no third-party host survives, the Papyr commands are
 * added, and an upstream change fails loudly instead of half-patching.
 */
import { describe, it, expect } from 'vitest';
import { patchEngine } from '../../scripts/texlive/patch-engine.mjs';

const UPSTREAM = [
  'var x=1;',
  'let texlive404_cache={};',
  'function kpse_find_file_impl(nameptr,format,_mustexist){return fetch("https://texlive2.swiftlatex.com/pdftex/x")}',
  'var moduleOverrides=Object.assign({},Module);',
  'self.texlive_endpoint="https://texlive2.swiftlatex.com/";',
  'self["onmessage"]=function(ev){let data=ev["data"];let cmd=data["cmd"]};',
].join('\n');

describe('patchEngine', () => {
  it('removes every reference to the third-party lookup service', () => {
    const out = patchEngine(UPSTREAM);
    expect(out).not.toContain('swiftlatex.com');
    expect(out).not.toMatch(/https?:\/\//);
  });

  it('defaults the tree to the directory above the engine script, same origin', () => {
    expect(patchEngine(UPSTREAM)).toContain('new URL("../",self.location.href)');
  });

  it('answers names missing from the index locally, without a request', () => {
    const out = patchEngine(UPSTREAM);
    expect(out).toContain('papyrLoadIndex');
    expect(out).toContain('if(!index[name]&&!papyrHave(TEXCACHEROOT+"/"+name)){continue}');
  });

  it('adds the commands the compile worker uses, and keeps the upstream handler', () => {
    const out = patchEngine(UPSTREAM);
    for (const cmd of ['papyr:preload', 'papyr:fetched', 'papyr:project', 'papyr:readfiles']) {
      expect(out).toContain(`"${cmd}"`);
    }
    expect(out).toContain('upstream.call(self,ev)');
  });

  it('refuses project paths that could leave the working directory', () => {
    const out = patchEngine(UPSTREAM);
    expect(out).toContain('path.split("/").indexOf("..")===-1');
    expect(out).toContain('!path.startsWith("/")');
  });

  it.each([
    ['the lookup block', UPSTREAM.replace('let texlive404_cache={};', '')],
    ['the endpoint default', UPSTREAM.replace('self.texlive_endpoint="https://texlive2.swiftlatex.com/";', '')],
    ['the message handler', UPSTREAM.replace('self["onmessage"]=function(ev)', 'self["onmessage"]=function(e)')],
  ])('fails when upstream no longer has %s', (_name, source) => {
    expect(() => patchEngine(source)).toThrow(/patch-engine/);
  });

  it('fails when a third-party URL is left behind elsewhere in the script', () => {
    expect(() => patchEngine(UPSTREAM + '\nfetch("https://texlive2.swiftlatex.com/other")')).toThrow(/third-party URL survived/);
  });
});
