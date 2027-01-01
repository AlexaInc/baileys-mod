// mlowenc shim: speaks the baileys-mod mlowenc wire protocol —
// argv[1] = bitrate (accepted, encoder default used), stdin = s16le PCM
// 16 kHz mono, stdout = per 60ms frame: uint16 BE length + MLow frame bytes.
package main

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"io"
	"os"

	"github.com/purpshell/meowcaller/mlow"
)

func main() {
	enc := mlow.NewMlowEncoder()
	r := bufio.NewReader(os.Stdin)
	w := bufio.NewWriter(os.Stdout)
	buf := make([]byte, 960*2)
	pcm := make([]float32, 960)
	for {
		n, err := io.ReadFull(r, buf)
		if n == 0 {
			break
		}
		for i := n; i < len(buf); i++ {
			buf[i] = 0
		}
		for i := 0; i < 960; i++ {
			pcm[i] = float32(int16(binary.LittleEndian.Uint16(buf[2*i:]))) / 32768.0
		}
		frame, eerr := enc.Encode(pcm)
		if eerr != nil {
			fmt.Fprintln(os.Stderr, "mlowenc encode:", eerr)
			os.Exit(1)
		}
		var lp [2]byte
		binary.BigEndian.PutUint16(lp[:], uint16(len(frame)))
		if _, err := w.Write(lp[:]); err != nil {
			os.Exit(1)
		}
		if _, err := w.Write(frame); err != nil {
			os.Exit(1)
		}
		if err := w.Flush(); err != nil {
			os.Exit(1)
		}
		if err == io.ErrUnexpectedEOF {
			break
		}
	}
}
