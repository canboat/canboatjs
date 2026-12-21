const { expect } = require('chai')
const { EventEmitter } = require('events')
const { Ydgw02 } = require('../dist/index')

// Feed the provider's public event interface and inspect its transport output.
describe('Yacht Devices outgoing source address', function () {
  function gateway(device) {
    const app = new EventEmitter()
    const sent = []
    app.on('ydwg02-out', (message) => sent.push(message))
    const stream = new Ydgw02({ app, createDevice: !!device }, 'tcp')
    stream.device = device
    if (device) device.stop = () => {}
    stream.sentAvailable = true
    return { app, sent, stream }
  }

  function line(src) {
    return `2026-11-25T12:00:00.000Z,2,129025,${src},255,8,00,01,02,03,04,05,06,07`
  }

  // The gateway adds the current time to each frame when a device is present.
  function withoutTime(message) {
    return message.replace(/^\d\d:\d\d:\d\d\.\d{3} /gm, 'TIME ')
  }

  it('uses the claimed address for text messages and follows address changes', function () {
    const device = { address: 100, cansend: true }
    const g = gateway(device)
    try {
      g.app.emit('nmea2000out', line(0))
      device.address = 101
      g.app.emit('nmea2000out', line(0))
      expect(g.sent.map(withoutTime)).to.deep.equal([
        'TIME R 09f80164 00 01 02 03 04 05 06 07\r\n',
        'TIME R 09f80165 00 01 02 03 04 05 06 07\r\n'
      ])
    } finally {
      g.stream.end()
    }
  })

  it('keeps the destination and priority when the claimed address is zero', function () {
    const g = gateway({ address: 0, cansend: true })
    try {
      g.app.emit(
        'nmea2000out',
        '2026-11-25T12:00:00.000Z,6,59904,37,17,3,14,f0,01'
      )
      expect(g.sent.map(withoutTime)).to.deep.equal([
        'TIME R 18ea1100 14 f0 01\r\n'
      ])
    } finally {
      g.stream.end()
    }
  })

  it('uses the claimed address in every fast-packet frame', function () {
    const g = gateway({ address: 100, cansend: true })
    try {
      const bytes = Array.from({ length: 34 }, (_, i) =>
        i.toString(16).padStart(2, '0')
      )
      g.app.emit(
        'nmea2000out',
        `2026-11-25T12:00:00.000Z,2,129284,0,255,34,${bytes.join(',')}`
      )
      expect(g.sent).to.have.length(1)
      const packet = withoutTime(g.sent[0])
      // The top three bits depend on earlier packets from this source.
      // Allow any starting sequence, but require it to match across frames.
      const first = packet.match(/^TIME R [0-9a-f]{8} ([02468ace])0 /)
      expect(first).not.to.equal(null)
      const seq = first[1]
      expect(packet).to.equal(
        `TIME R 09f90464 ${seq}0 22 00 01 02 03 04 05\r\n` +
          `TIME R 09f90464 ${seq}1 06 07 08 09 0a 0b 0c\r\n` +
          `TIME R 09f90464 ${seq}2 0d 0e 0f 10 11 12 13\r\n` +
          `TIME R 09f90464 ${seq}3 14 15 16 17 18 19 1a\r\n` +
          `TIME R 09f90464 ${seq}4 1b 1c 1d 1e 1f 20 21\r\n`
      )
    } finally {
      g.stream.end()
    }
  })

  it('preserves the null source address, as the JSON send path does', function () {
    const g = gateway({ address: 100, cansend: true })
    try {
      g.app.emit('nmea2000out', line(254))
      expect(g.sent.map(withoutTime)).to.deep.equal([
        'TIME R 09f801fe 00 01 02 03 04 05 06 07\r\n'
      ])
    } finally {
      g.stream.end()
    }
  })

  it('leaves the supplied address intact without a local device', function () {
    const g = gateway()
    try {
      g.app.emit('nmea2000out', line(32))
      expect(g.sent).to.deep.equal(['09f80120 00 01 02 03 04 05 06 07\r\n'])
    } finally {
      g.stream.end()
    }
  })

  it('does not transmit before the local device can send', function () {
    const g = gateway({ address: 100, cansend: false })
    try {
      g.app.emit('nmea2000out', line(0))
      expect(g.sent).to.deep.equal([])
    } finally {
      g.stream.end()
    }
  })
})
