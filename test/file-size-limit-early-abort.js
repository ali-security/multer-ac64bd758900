/* eslint-env mocha */

var assert = require('assert')
var fs = require('fs')
var http = require('http')
var net = require('net')

var multer = require('../')
var makeMiddleware = require('../lib/make-middleware')
var temp = require('fs-temp')
var rimraf = require('rimraf')

// @see https://github.com/expressjs/multer/issues/344
//
// A file over limits.fileSize used to be reported only once the client had
// sent the whole request body: the truncated file stream was not ended until
// busboy had parsed the rest of the part, and the error then waited for the
// request to end. A client slowly sending a huge file kept the upload, and the
// partial file, alive for as long as it kept sending.
describe('File size limit early abort', function () {
  var boundary = 'EarlyAbortBoundary'
  var chunkSize = 16 * 1024
  var fileSize = 64 * chunkSize
  var limit = 100000

  var server = null
  var sockets = []
  var uploadDir = null

  beforeEach(function (done) {
    temp.mkdir(function (err, dir) {
      if (err) return done(err)

      uploadDir = dir
      done()
    })
  })

  afterEach(function (done) {
    sockets.forEach(function (socket) { socket.destroy() })
    sockets = []

    function cleanup () {
      rimraf(uploadDir, done)
    }

    if (!server) return cleanup()

    server.close(function () { cleanup() })
    server = null
  })

  // Sends one file part of `fileSize` bytes, a chunk every few milliseconds,
  // to a server running `upload`. `check` gets the error the middleware passed
  // to next(), how many bytes the client had written by then, and the size of
  // the whole request body.
  function uploadSlowly (upload, check, done) {
    var head = Buffer.from(
      '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="file"; filename="big.bin"\r\n' +
      'Content-Type: application/octet-stream\r\n\r\n'
    )
    var tail = Buffer.from('\r\n--' + boundary + '--\r\n')
    var chunk = Buffer.alloc(chunkSize, 0x41)
    var total = head.length + fileSize + tail.length

    var client = null
    var sent = 0
    var fileBytesSent = 0
    var finished = false

    function finish (err) {
      if (finished) return
      finished = true
      if (client) client.destroy()
      done(err)
    }

    server = http.createServer(function (req, res) {
      upload(req, res, function (err) {
        var sentAtNext = sent

        res.statusCode = err ? 413 : 200
        res.end()

        try {
          check(err, sentAtNext, total)
        } catch (checkErr) {
          return finish(checkErr)
        }

        finish()
      })
    })

    server.on('connection', function (socket) {
      sockets.push(socket)
    })

    server.listen(0, '127.0.0.1', function () {
      client = http.request({
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: '/',
        agent: false,
        headers: {
          'Content-Type': 'multipart/form-data; boundary=' + boundary,
          'Content-Length': total
        }
      })

      // The server answers, and may close the connection, before the client is
      // done sending; that is the point of the test.
      client.on('error', function () {})
      client.on('response', function (res) { res.resume() })

      function writeNext () {
        if (finished) return

        if (fileBytesSent < fileSize) {
          client.write(chunk)
          fileBytesSent += chunk.length
          sent += chunk.length
          return setTimeout(writeNext, 5)
        }

        client.end(tail)
        sent += tail.length
      }

      client.write(head)
      sent += head.length
      writeNext()
    })
  }

  function assertEarlyLimitError (err, sentAtNext, total) {
    assert.ok(err, 'an error was given')
    assert.strictEqual(err.code, 'LIMIT_FILE_SIZE')
    assert.strictEqual(err.field, 'file')
    assert.ok(sentAtNext < total,
      'LIMIT_FILE_SIZE was reported only after the client sent the whole body (' +
      sentAtNext + ' of ' + total + ' bytes)')
  }

  it('should report the limit before the whole file is received (memory storage)', function (done) {
    this.timeout(10000)

    var upload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: limit }
    }).single('file')

    uploadSlowly(upload, assertEarlyLimitError, done)
  })

  it('should report the limit and remove the partial file before the whole file is received (disk storage)', function (done) {
    this.timeout(10000)

    var upload = multer({
      storage: multer.diskStorage({ destination: uploadDir }),
      limits: { fileSize: limit }
    }).single('file')

    uploadSlowly(upload, function (err, sentAtNext, total) {
      assertEarlyLimitError(err, sentAtNext, total)

      var files = fs.readdirSync(uploadDir)
      assert.strictEqual(files.length, 0, 'partial file left behind: ' + files.join(', '))
    }, done)
  })

  it('should report the limit early when an async fileFilter accepted the file', function (done) {
    this.timeout(10000)

    var upload = multer({
      storage: multer.diskStorage({ destination: uploadDir }),
      fileFilter: function (req, file, cb) {
        setImmediate(function () { cb(null, true) })
      },
      limits: { fileSize: limit }
    }).single('file')

    uploadSlowly(upload, function (err, sentAtNext, total) {
      assertEarlyLimitError(err, sentAtNext, total)

      var files = fs.readdirSync(uploadDir)
      assert.strictEqual(files.length, 0, 'partial file left behind: ' + files.join(', '))
    }, done)
  })

  it('should report the limit early when it was hit while an async fileFilter was pending', function (done) {
    this.timeout(10000)

    var upload = multer({
      storage: multer.memoryStorage(),
      fileFilter: function (req, file, cb) {
        // The first chunk alone is over the limit, so 'limit' fires before the
        // file is accepted.
        setTimeout(function () { cb(null, true) }, 50)
      },
      limits: { fileSize: 1024 }
    }).single('file')

    uploadSlowly(upload, assertEarlyLimitError, done)
  })
})

// After the early LIMIT_FILE_SIZE the client may keep sending the rest of the
// body. The connection is closed in stages (RFC 9112 section 9.6): response,
// half-close, then read and discard for a bounded number of bytes and time.
describe('File size limit lingering close', function () {
  var boundary = 'LingerBoundary'
  var limit = 100000
  var partHead = '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="big.bin"\r\n' +
    'Content-Type: application/octet-stream\r\n\r\n'
  var tail = '\r\n--' + boundary + '--\r\n'

  var defaults = { maxBytes: makeMiddleware.lingerLimits.maxBytes, maxMs: makeMiddleware.lingerLimits.maxMs }
  var server = null
  var requests = []
  var serverSockets = []
  var clients = []

  function requestHead (url, length) {
    return 'POST ' + url + ' HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n' +
      'Content-Type: multipart/form-data; boundary=' + boundary + '\r\n' +
      'Content-Length: ' + length + '\r\n\r\n'
  }

  function startServer (cb) {
    var upload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: limit }
    }).single('file')

    server = http.createServer(function (req, res) {
      requests.push(req.url)
      upload(req, res, function (err) {
        res.statusCode = err ? 413 : 200
        res.end()
      })
    })
    server.on('connection', function (socket) { serverSockets.push(socket) })
    server.listen(0, '127.0.0.1', cb)
  }

  // A client that does not stop when it is told to, like the one in
  // expressjs/multer#344; it keeps its write side open after the server's FIN.
  function rawClient () {
    var chunks = []
    var client = net.connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true })

    client.on('error', function () {})
    client.on('data', function (chunk) { chunks.push(chunk) })
    client.response = function () { return Buffer.concat(chunks).toString('latin1') }
    clients.push(client)
    return client
  }

  beforeEach(function () {
    requests = []
    serverSockets = []
    clients = []
  })

  afterEach(function (done) {
    makeMiddleware.lingerLimits.maxBytes = defaults.maxBytes
    makeMiddleware.lingerLimits.maxMs = defaults.maxMs
    clients.forEach(function (client) { client.destroy() })
    serverSockets.forEach(function (socket) { socket.destroy() })

    if (!server) return done()

    server.close(function () { done() })
    server = null
  })

  it('should stop reading and close the connection after a bounded number of bytes', function (done) {
    this.timeout(10000)
    makeMiddleware.lingerLimits.maxBytes = 256 * 1024

    startServer(function () {
      var client = rawClient()
      var chunk = Buffer.alloc(64 * 1024, 0x41)
      var attempt = 16 * 1024 * 1024
      var sent = 0

      client.write(requestHead('/', 64 * 1024 * 1024) + partHead)

      var timer = setInterval(function () {
        if (sent >= attempt) return client.destroy()

        client.write(chunk)
        sent += chunk.length
      }, 2)

      client.on('close', function () {
        clearInterval(timer)

        try {
          assert.ok(/^HTTP\/1\.1 413 /.test(client.response()), 'the client did not get the 413')
          assert.ok(sent < attempt, 'the server kept reading until the client stopped')
          assert.ok(serverSockets[0].bytesRead < 3 * 1024 * 1024,
            'the server read ' + serverSockets[0].bytesRead + ' bytes')
        } catch (err) {
          return done(err)
        }

        done()
      })
    })
  })

  it('should half-close after the response and close an idle connection after the time bound', function (done) {
    this.timeout(10000)
    makeMiddleware.lingerLimits.maxMs = 200

    startServer(function () {
      var client = rawClient()
      var finAt = 0

      // over the limit, then silence
      client.write(Buffer.concat([
        Buffer.from(requestHead('/', 64 * 1024 * 1024) + partHead),
        Buffer.alloc(200 * 1024, 0x41)
      ]))

      // An idle client cannot tell that the server closed, so watch the server side.
      client.on('end', function () {
        finAt = Date.now()

        serverSockets[0].once('close', function () {
          var lingered = Date.now() - finAt

          try {
            assert.ok(/^HTTP\/1\.1 413 /.test(client.response()), 'the client did not get the 413')
            assert.ok(lingered >= 150, 'the server closed after only ' + lingered + ' ms')
            assert.ok(lingered < 5000, 'the server closed after ' + lingered + ' ms')
          } catch (err) {
            return done(err)
          }

          done()
        })
      })
    })
  })

  it('should close right away once the client stops sending after the 413', function (done) {
    this.timeout(10000)

    startServer(function () {
      var client = rawClient()
      var startedAt = Date.now()

      client.write(Buffer.concat([
        Buffer.from(requestHead('/', 64 * 1024 * 1024) + partHead),
        Buffer.alloc(200 * 1024, 0x41)
      ]))

      client.on('end', function () { client.end() })
      client.on('close', function () {
        var took = Date.now() - startedAt

        try {
          assert.ok(/^HTTP\/1\.1 413 /.test(client.response()), 'the client did not get the 413')
          assert.ok(took < 3000, 'the server held the connection for ' + took + ' ms')
        } catch (err) {
          return done(err)
        }

        done()
      })
    })
  })

  it('should not parse what the client sends after the 413 as another request', function (done) {
    this.timeout(10000)

    startServer(function () {
      var client = rawClient()
      var body = Buffer.concat([
        Buffer.from(partHead),
        Buffer.alloc(150000, 0x41),
        Buffer.from(tail)
      ])

      client.write(Buffer.concat([Buffer.from(requestHead('/first', body.length)), body]))

      // the server half-closes once the response is out; now pipeline another request
      client.on('end', function () {
        client.write('POST /second HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n')

        setTimeout(function () {
          try {
            assert.deepStrictEqual(requests, ['/first'])
          } catch (err) {
            return done(err)
          }

          done()
        }, 300)
      })
    })
  })

  it('should answer an oversized upload with 413 and Connection: close', function (done) {
    this.timeout(10000)

    startServer(function () {
      var body = Buffer.concat([
        Buffer.from(partHead),
        Buffer.alloc(3 * 1024 * 1024, 0x41),
        Buffer.from(tail)
      ])

      var responded = false
      var req = http.request({
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: '/',
        agent: false,
        headers: {
          'Content-Type': 'multipart/form-data; boundary=' + boundary,
          'Content-Length': body.length,
          Connection: 'keep-alive'
        }
      }, function (res) {
        try {
          assert.strictEqual(res.statusCode, 413)
          assert.strictEqual(res.headers.connection, 'close')
        } catch (err) {
          return done(err)
        }

        res.resume()
        res.on('end', function () {
          responded = true
          done()
        })
      })

      // the client may be reset while it tears down, after it has the response
      req.on('error', function (err) { if (!responded) done(err) })
      req.end(body)
    })
  })

  it('should keep the connection alive for an upload within the limit', function (done) {
    startServer(function () {
      var body = Buffer.concat([Buffer.from(partHead), Buffer.alloc(1000, 0x41), Buffer.from(tail)])

      var responded = false
      var req = http.request({
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: '/',
        agent: false,
        headers: {
          'Content-Type': 'multipart/form-data; boundary=' + boundary,
          'Content-Length': body.length,
          Connection: 'keep-alive'
        }
      }, function (res) {
        try {
          assert.strictEqual(res.statusCode, 200)
          assert.notStrictEqual(res.headers.connection, 'close')
        } catch (err) {
          return done(err)
        }

        res.resume()
        res.on('end', function () {
          responded = true
          done()
        })
      })

      // the client may be reset while it tears down, after it has the response
      req.on('error', function (err) { if (!responded) done(err) })
      req.end(body)
    })
  })
})
