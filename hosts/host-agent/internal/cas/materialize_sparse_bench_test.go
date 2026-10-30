package cas

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// Exercise the full restore path, including manifest decoding, sparse output,
// chunk verification and publication. The snapshot has 10,240 chunks, matching
// a 10 GiB rootfs; 4 KiB chunks keep the owned fixture small. Objects are served
// locally so network variance cannot hide per-chunk CPU/allocation overhead.
func BenchmarkMaterializeSparse(b *testing.B) {
	benchmarkMaterializeSparse(b, 4096, []int{0, 64, 1})
}

func BenchmarkMaterializeProductionZeros(b *testing.B) {
	benchmarkMaterializeSparse(b, ChunkSize, []int{0})
}

func benchmarkMaterializeSparse(b *testing.B, size int, scenarios []int) {
	logger := log.Writer()
	log.SetOutput(io.Discard)
	b.Cleanup(func() { log.SetOutput(logger) })
	for _, dataEvery := range scenarios {
		b.Run(fmt.Sprintf("dataEvery%d", dataEvery), func(b *testing.B) {
			const chunks = 10240
			dir := b.TempDir()
			oldCache := LocalChunkDir
			LocalChunkDir = filepath.Join(dir, "chunks")
			b.Cleanup(func() { LocalChunkDir = oldCache })
			fake := &fakeS3{bucket: "cas-test", objs: map[string][]byte{}}
			const prefix, template = "sparse-bench", "snapshot"
			key := ManifestKey(prefix, template)
			data := bytes.Repeat([]byte{0xa5}, size)
			sum := sha256.Sum256(data)
			dataSHA := hex.EncodeToString(sum[:])
			fake.put(prefix+"/"+ChunkKeyPrefix+"/"+dataSHA[:2]+"/"+dataSHA, data)
			manifest := &Manifest{Version: ManifestVersion, ChunkSize: size,
				TotalSize: int64(chunks) * int64(size), ChunkCount: chunks, HashAlgo: "sha256",
				Chunks: make([]string, chunks)}
			zero := zeroChunkSHA(size)
			for i := range manifest.Chunks {
				manifest.Chunks[i] = zero
				if dataEvery > 0 && i%dataEvery == 0 {
					manifest.Chunks[i] = dataSHA
				}
			}
			encoded, _, err := manifest.Encode()
			if err != nil {
				b.Fatal(err)
			}
			fake.put(key, encoded)
			server := httptest.NewServer(fake)
			b.Cleanup(server.Close)
			endpoint, err := url.Parse(server.URL)
			if err != nil {
				b.Fatal(err)
			}
			client, err := minio.New(endpoint.Host, &minio.Options{
				Creds:  credentials.NewStaticV4("test", "testtest", ""),
				Region: "us-east-1", BucketLookup: minio.BucketLookupPath,
			})
			if err != nil {
				b.Fatal(err)
			}
			materializer := NewMaterializer(client, fake.bucket, prefix)
			output := filepath.Join(dir, "rootfs.ext4")
			request := MaterializeRequest{Bucket: fake.bucket, TemplateID: template,
				ManifestS3Key: key, RootfsPath: output, ExpectedSize: int64(chunks) * int64(size)}
			// Populate data chunks before timing; every timed attempt still fetches
			// and validates its manifest and creates a new sparse output file.
			if err := materializer.MaterializeWith(context.Background(), request); err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			var before syscall.Rusage
			if err := syscall.Getrusage(syscall.RUSAGE_SELF, &before); err != nil {
				b.Fatal(err)
			}
			for range b.N {
				if err := os.Remove(output); err != nil {
					b.Fatal(err)
				}
				if err := materializer.MaterializeWith(context.Background(), request); err != nil {
					b.Fatal(err)
				}
			}
			b.StopTimer()
			var after syscall.Rusage
			if err := syscall.Getrusage(syscall.RUSAGE_SELF, &after); err != nil {
				b.Fatal(err)
			}
			cpu := after.Utime.Nano() + after.Stime.Nano() - before.Utime.Nano() - before.Stime.Nano()
			b.ReportMetric(float64(cpu)/float64(b.N), "cpu-ns/op")
		})
	}
}

func BenchmarkZeroChunkSHA(b *testing.B) {
	sum := sha256.Sum256(make([]byte, ChunkSize))
	want := hex.EncodeToString(sum[:])
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		if got := zeroChunkSHA(ChunkSize); got != want {
			b.Fatal("zero chunk identity changed")
		}
	}
}
