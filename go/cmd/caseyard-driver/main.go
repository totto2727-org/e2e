package main

import (
	"fmt"
	"os"

	"github.com/totto2727-org/e2e/go/internal/driver"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "serve-stdio" {
		if err := driver.ServeStdio(os.Stdin, os.Stdout); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(driver.Run(os.Args[1:], os.Stdout))
}
