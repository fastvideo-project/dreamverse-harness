/** The rules of canvas links: what a node offers as an input, the roles it fills, staging, and the links that apply. */
import { describe, expect, it } from 'vitest'
import type { VersionKind } from '@dv/ui-kit/registries.ts'
import type { WireOperation } from '@dv/ui-kit/types.ts'
import { asset, fixtureState, record } from '../../ui-kit/tests/fixture.client.tsx'
import type { CanvasNode } from '../src/client/graph.ts'
import { linkRoles, linkSourceOf, liveLinks, offerFor, stageLink } from '../src/client/links.ts'
import type { StagedLink } from '../src/client/links.ts'

/**
 * @param id - the node ID, also the ID of its one version.
 * @param entry - the parts of its entry under test.
 * @returns a drawn node of a plain type.
 */
function nodeOf(id: string, entry: Partial<Pick<CanvasNode, 'ref' | 'preview' | 'assets' | 'emptyMedia'>> = {}): CanvasNode {
  return {
    id, type: 'plain', title: id, assets: [], versions: [id], record: { ...record({ id, operation: 'test.make' }), operation: 'test.make' },
    sizing: { kind: 'window', defaultSize: { width: 100, height: 100 }, minSize: { width: 50, height: 50 } },
    nodeType: { id: '@dv/ui-test', type: 'plain', label: () => 'Plain', color: '', entry: () => ({ title: id, sizing: { kind: 'window', defaultSize: { width: 100, height: 100 }, minSize: { width: 50, height: 50 } } }) },
    node: { kind: 'plain', name: null, versions: [id], current: id, shown: id, position: { x: 0, y: 0, width: null, height: null } },
    flags: { stale: false, rendering: false, failed: false, superseded: false }, badges: [], ...entry,
  }
}

const CHARACTERS: VersionKind = {
  kind: 'character', label: () => '角色', node: () => null, latest: () => [{ id: 'hero', version: 3 }],
  name: () => 'Hero', assets: () => [],
}

const RENDER: WireOperation = {
  name: 'shot.render', version: '1', description: '', params: {}, outputs: [], deterministic: false, resource: 'gpu',
  inputs: {
    reference: { type: 'any', description: '', many: true, versioned: true },
    first_frame: { type: 'image', description: '' },
    clip: { type: 'video', description: '' },
  },
}

describe('canvas links', () => {
  const state = fixtureState()
  state.assets.push(asset('still.png', 'image/png', 'u9', null, 'asset.import'))

  it('offers the asset a node names, the newest version of a versioned item, else every asset it shows, else what fills an empty node', () => {
    const one = (ref: string, media: string) => ({ offers: [{ ref, media }], empty: null })
    expect(linkSourceOf(nodeOf('a', { ref: { kind: 'asset', id: 'still.png' } }), state, [CHARACTERS])).toEqual(one('still.png', 'image'))
    expect(linkSourceOf(nodeOf('c', { ref: { kind: 'character', id: 'hero' } }), state, [CHARACTERS])).toEqual(one('hero@3', 'version'))
    expect(linkSourceOf(nodeOf('c', { ref: { kind: 'location', id: 'alley' } }), state, [CHARACTERS])).toBeNull()
    expect(linkSourceOf(nodeOf('t', { assets: ['shot1.mp4', 'missing.png', 'shot1-last.png'] }), state, [])).toEqual({
      offers: [{ ref: 'shot1.mp4', media: 'video' }, { ref: 'shot1-last.png', media: 'image' }], empty: null,
    })
    expect(linkSourceOf(nodeOf('e'), state, [])).toBeNull()
    expect(linkSourceOf(nodeOf('m', { assets: ['missing.png'] }), state, [])).toBeNull()
    expect(linkSourceOf(nodeOf('b', { emptyMedia: 'image' }), state, [])).toEqual({ offers: [], empty: 'image' })
  })

  it('fits a role that an offer or an empty node\'s media fills, and gives each role its first offer that fills it', () => {
    const take = { offers: [{ ref: 'shot1.mp4', media: 'video' }, { ref: 'shot1-last.png', media: 'image' }], empty: null }
    expect(linkRoles(RENDER, take)).toEqual([{ role: 'reference', fits: true }, { role: 'first_frame', fits: true }, { role: 'clip', fits: true }])
    expect([offerFor(RENDER, 'reference', take), offerFor(RENDER, 'first_frame', take), offerFor(RENDER, 'clip', take), offerFor(RENDER, 'other', take)])
      .toEqual(['shot1.mp4', 'shot1-last.png', 'shot1.mp4', null])
    const version = { offers: [{ ref: 'hero@3', media: 'version' }], empty: null }
    expect(linkRoles(RENDER, version)).toEqual([{ role: 'reference', fits: true }, { role: 'first_frame', fits: false }, { role: 'clip', fits: false }])
    const empty = { offers: [], empty: 'image' }
    expect(linkRoles(RENDER, empty)).toEqual([{ role: 'reference', fits: true }, { role: 'first_frame', fits: true }, { role: 'clip', fits: false }])
    expect(offerFor(RENDER, 'first_frame', empty)).toBeNull()
  })

  it('keeps the newest link of a role that takes one input and one link per node of a role that takes several', () => {
    const link = (from: string, role: string): StagedLink => ({ from, to: 't', role, record: 't' })
    const one = stageLink(stageLink([], link('a', 'first_frame'), false), link('b', 'first_frame'), false)
    expect(one.map(each => each.from)).toEqual(['b'])
    const several = [link('a', 'reference'), link('b', 'reference'), link('a', 'reference')]
      .reduce<StagedLink[]>((links, each) => stageLink(links, each, true), [])
    expect(several.map(each => each.from)).toEqual(['b', 'a'])
  })

  it('applies a link while both nodes are drawn and the target shows the version it showed when the link was staged', () => {
    const links: StagedLink[] = [
      { from: 'a', to: 't', role: 'reference', record: 't' },
      { from: 'gone', to: 't', role: 'reference', record: 't' },
      { from: 'a', to: 'u', role: 'reference', record: 'u-old' },
    ]
    const nodes = [nodeOf('a'), nodeOf('t'), { ...nodeOf('u'), record: { ...nodeOf('u').record, id: 'u-new' } }]
    expect(liveLinks(links, nodes).map(each => `${each.from}>${each.to}`)).toEqual(['a>t'])
  })
})
