import { expect, test } from 'vitest'
import { lanAddressRank, sortLanAddresses } from '../packages/node-agent/src/discovery.js'

test('sorts real LAN addresses ahead of virtual TUN, link-local and gateway addresses deterministically', () => {
  const input = [
    '198.18.0.1',
    '169.254.10.20',
    '192.168.56.1',
    '172.20.4.9',
    '10.8.0.3',
    '192.168.0.111',
  ]
  const sorted = sortLanAddresses(input)
  expect(sorted).toEqual([
    '192.168.0.111',
    '10.8.0.3',
    '172.20.4.9',
    '192.168.56.1',
    '198.18.0.1',
    '169.254.10.20',
  ])
  // Pure and deterministic: input order and duplicate entries do not matter.
  expect(sortLanAddresses([...input].reverse())).toEqual(sorted)
  expect(sortLanAddresses([...input, '192.168.0.111', '198.18.0.1'])).toEqual(sorted)
  expect(lanAddressRank('192.168.0.111')).toBeLessThan(lanAddressRank('198.18.0.1'))
  expect(lanAddressRank('169.254.10.20')).toBeGreaterThan(lanAddressRank('198.18.0.1'))
})
