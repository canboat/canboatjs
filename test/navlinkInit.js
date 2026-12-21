const { expect } = require('chai')
const { EventEmitter } = require('events')
const net = require('net')
const split = require('split')
const { iKonvertStream } = require('../dist/ikonvert')

// #596: the gateway's web configuration may leave it already initialised.
// Model the vendor's command responses over TCP; no physical gateway is used.
describe('NavLink2 initialisation', function () {
  for (const alreadyInitialised of [true, false]) {
    it(`configures a ${alreadyInitialised ? 'running' : 'fresh'} gateway`, async function () {
      let initialised = alreadyInitialised
      let peer
      const commands = []
      let finish
      const complete = new Promise((resolve) => {
        finish = resolve
      })
      const server = net.createServer((socket) => {
        peer = socket
        const lines = socket.pipe(split())
        lines.on('data', (raw) => {
          const command = raw.toString().trim()
          if (!command) return
          commands.push(command)
          let reply
          if (command === '$PDGY,N2NET_OFFLINE') {
            reply = '$PDGY,TEXT,Digital_Yacht_NavLink2'
          } else if (command === '$PDGY,N2NET_RESET') {
            initialised = false
            reply = '$PDGY,ACK,N2NET_RESET'
          } else if (command === '$PDGY,N2NET_MODE,15') {
            reply = '$PDGY,ACK,N2NET_MODE'
          } else if (command === '$PDGY,TX_LIMIT,OFF') {
            reply = '$PDGY,ACK,TX_LIMIT'
          } else if (command.startsWith('$PDGY,TX_LIST,')) {
            reply = initialised
              ? '$PDGY,NAK,ALREADY_INITIALISED'
              : '$PDGY,ACK,TX_LIST'
          } else if (command === '$PDGY,N2NET_INIT,ALL') {
            initialised = true
            reply = '$PDGY,ACK,N2NET_INIT,ALL'
          }
          if (reply) socket.write(reply + '\r\n')
        })
        socket.write('$PDGY,000000,,,,,,,\r\n')
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const app = new EventEmitter()
      const socket = net.connect(server.address().port, '127.0.0.1')
      app.on('navlink2-out', (command) => socket.write(command))
      app.on('nmea2000OutAvailable', () => finish(true))
      const stream = new iKonvertStream({
        app,
        tcp: true,
        allowFactoryReset: true
      })
      const incoming = socket.pipe(split())
      incoming.on('data', (line) => stream.write(line))
      let timeout
      try {
        const setup = await Promise.race([
          complete,
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('setup timed out')),
              1500
            )
          })
        ])
        expect(setup, `commands: ${commands.join('; ')}`).to.equal(true)
        expect(stream.cansend).to.equal(true)
        const names = commands.map((c) => c.split(',')[1])
        const configure = ['N2NET_MODE', 'TX_LIMIT', 'TX_LIST']
        expect(names).to.deep.equal([
          'N2NET_OFFLINE',
          ...configure,
          ...(alreadyInitialised ? ['N2NET_RESET', ...configure] : []),
          'N2NET_INIT'
        ])
        const frame = '!PDGY,129033,3,160,255,9688.16,7U/cwPIuAAA='
        const delivered = new Promise((resolve) => stream.once('data', resolve))
        peer.write(frame + '\r\n')
        expect(await delivered).to.equal(frame)
      } finally {
        clearTimeout(timeout)
        stream.end()
        incoming.destroy()
        socket.destroy()
        if (peer) peer.destroy()
        await new Promise((resolve) => server.close(resolve))
      }
    })
  }

  function gateway(options = {}, start = true) {
    const app = new EventEmitter()
    const commands = []
    const errors = []
    const tcp = options.tcp !== false
    app.on(tcp ? 'navlink2-out' : 'ikonvertOut', (c) =>
      commands.push(c.trim().split(',')[1])
    )
    app.setProviderError = (_, msg) => errors.push(msg)
    const stream = new iKonvertStream({ app, tcp, ...options })
    const line = (msg) => stream.write('$PDGY,' + msg)
    const banner = () => line('TEXT,Digital_Yacht_NavLink2')
    const configure = () => {
      if (tcp) line('ACK,N2NET_MODE')
      line('ACK,TX_LIMIT')
    }
    line('000000,,,,,,,')
    banner()
    if (start) configure()
    return { stream, commands, errors, line, banner, configure }
  }

  it('leaves an already configured gateway alone by default', function () {
    const g = gateway()
    g.line('NAK,ALREADY_INITIALISED')
    g.stream.sentTime = Date.now() - 5100
    g.line('000000,,,,,,,')
    expect(g.commands).to.deep.equal([
      'N2NET_OFFLINE',
      'N2NET_MODE',
      'TX_LIMIT',
      'TX_LIST'
    ])
    expect(g.errors).to.have.length(1)
    expect(g.stream.cansend).to.equal(false)
    g.stream.end()
  })

  it('never resets a serial gateway or reacts to a different rejection', function () {
    for (const tcp of [false, true]) {
      const g = gateway({ tcp, allowFactoryReset: true })
      g.line(tcp ? 'NAK,UNKNOWN_PGN' : 'NAK,ALREADY_INITIALISED')
      expect(g.commands).to.include('TX_LIST')
      expect(g.commands).not.to.include('N2NET_RESET')
      g.stream.end()
    }
  })

  it('does not mistake a delayed TX_LIMIT rejection for a TX_LIST rejection', function () {
    const g = gateway({ allowFactoryReset: true }, false)
    g.line('ACK,N2NET_MODE')
    g.line('000000,,,,,,,')
    g.line('NAK,ALREADY_INITIALISED')
    expect(g.commands.at(-1)).to.equal('TX_LIST')
    expect(g.commands).not.to.include('N2NET_RESET')
    g.stream.end()
  })

  it('does not reset on ambiguous replies after retrying a command', function () {
    const g = gateway({ allowFactoryReset: true }, false)
    g.line('ACK,N2NET_MODE')
    g.stream.sentTime = Date.now() - 5100
    g.line('000000,,,,,,,')
    expect(g.commands.slice(-2)).to.deep.equal(['TX_LIMIT', 'TX_LIMIT'])
    g.line('ACK,TX_LIMIT')
    g.line('NAK,ALREADY_INITIALISED')
    expect(g.commands.at(-1)).to.equal('TX_LIST')
    expect(g.commands).not.to.include('N2NET_RESET')
    g.stream.end()
  })

  it('discards unused reset permission after successful setup', function () {
    const g = gateway({ allowFactoryReset: true })
    g.line('ACK,TX_LIST')
    g.line('ACK,N2NET_INIT,ALL')
    expect(g.stream.cansend).to.equal(true)
    g.banner()
    g.configure()
    g.line('NAK,ALREADY_INITIALISED')
    expect(g.commands).not.to.include('N2NET_RESET')
    expect(g.stream.cansend).to.equal(false)
    g.stream.end()
  })

  it('does not repeat a refused or unacknowledged reset', function () {
    for (const refused of [true, false]) {
      const g = gateway({ allowFactoryReset: true })
      g.line('NAK,ALREADY_INITIALISED')
      if (refused) g.line('NAK,WRONG_MODE')
      for (let i = 0; i < 2; i++) {
        g.stream.sentTime = Date.now() - 5100
        g.line('000000,,,,,,,')
      }
      g.line('ACK,N2NET_RESET')
      expect(g.commands.filter((c) => c === 'N2NET_RESET')).to.have.length(1)
      expect(g.commands.at(-1)).to.equal('N2NET_RESET')
      expect(g.stream.cansend).to.equal(false)
      expect(g.errors).to.have.length(1)
      g.stream.end()
    }
  })

  it('allows only one recovery per stream, including after a reboot', function () {
    const g = gateway({ allowFactoryReset: true })
    g.line('NAK,ALREADY_INITIALISED')
    g.line('ACK,N2NET_RESET')
    g.configure()
    g.line('ACK,TX_LIST')
    g.line('ACK,N2NET_INIT,ALL')
    expect(g.stream.cansend).to.equal(true)
    g.banner()
    g.configure()
    expect(g.commands.at(-1)).to.equal('TX_LIST')
    g.line('NAK,ALREADY_INITIALISED')
    expect(g.commands.filter((c) => c === 'N2NET_RESET')).to.have.length(1)
    expect(g.errors).to.have.length(1)
    expect(g.stream.cansend).to.equal(false)
    g.stream.end()
  })
})
