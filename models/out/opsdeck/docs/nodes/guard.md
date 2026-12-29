---
architecture: ../../../../opsdeck.architecture.json
node-id: guard
id: "guard"
title: "opsdeck-guard"
---

# opsdeck-guard

## Details
<div class="table-container">
    <table>
        <tbody>
        <tr>
            <th>Unique Id</th>
            <td>guard</td>
        </tr>
        <tr>
            <th>Name</th>
            <td>opsdeck-guard</td>
        </tr>
        <tr>
            <th>Description</th>
            <td>Inspects every Docker API request body, update mode</td>
        </tr>
        <tr>
            <th>Node Type</th>
            <td>service</td>
        </tr>
        </tbody>
    </table>
</div>

## Interfaces
<p class="empty-message">No interfaces defined.</p>

## Related Nodes
<p align="center">
  <img src="_diagrams/guard-1.svg" alt="Diagram 1" />
</p>

## Controls
### Body Inspection

Create only as replacement of renamed container; host-config must match

<div class="table-container">
    <table>
        <thead>
        <tr>
            <th>Key</th>
            <th>Value</th>
        </tr>
        </thead>
        <tbody>
        <tr>
            <td><b>Opsdeck Guard Body</b></td>
            <td>
                <table class="nested-table">
                        <tbody>
                        <tr>
                            <td><b>Requirement Url</b></td>
                            <td>
                                https://calm.finos.org/release/1.2/meta/control-requirement.json
                                    </td>
                        </tr>
                        <tr>
                            <td><b>Control Id</b></td>
                            <td>
                                opsdeck-guard-body
                                    </td>
                        </tr>
                        <tr>
                            <td><b>Name</b></td>
                            <td>
                                Body-aware Docker guard
                                    </td>
                        </tr>
                        <tr>
                            <td><b>Description</b></td>
                            <td>
                                Requests failing any rule are refused
                                    </td>
                        </tr>
                        </tbody>
                    </table>
            </td>
        </tr>
        </tbody>
    </table>
</div>


## Metadata
<p class="empty-message">No metadata defined.</p>
