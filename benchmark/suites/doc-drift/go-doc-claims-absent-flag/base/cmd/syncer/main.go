package main

import (
	"flag"
	"fmt"
	"io"
	"os"
)

type config struct {
	source  string
	dest    string
	workers int
}

func parseFlags(args []string, stderr io.Writer) (config, error) {
	fs := flag.NewFlagSet("syncer", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var cfg config
	fs.StringVar(&cfg.source, "source", "", "source directory to read")
	fs.StringVar(&cfg.dest, "dest", "", "destination directory to write")
	fs.IntVar(&cfg.workers, "workers", 4, "number of copy workers")
	if err := fs.Parse(args); err != nil {
		return config{}, err
	}
	if cfg.source == "" || cfg.dest == "" {
		return config{}, fmt.Errorf("both --source and --dest are required")
	}
	if cfg.workers < 1 {
		return config{}, fmt.Errorf("--workers must be at least 1")
	}
	return cfg, nil
}

func main() {
	cfg, err := parseFlags(os.Args[1:], os.Stderr)
	if err != nil {
		os.Exit(2)
	}
	fmt.Printf("syncing %s -> %s with %d workers\n", cfg.source, cfg.dest, cfg.workers)
}
